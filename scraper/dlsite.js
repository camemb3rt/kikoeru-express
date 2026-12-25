const cheerio = require('cheerio');

const axios = require('./axios');
const { config } = require('../config');
const { nameToUUID } = require('./utils');

const TITLE_PATTERN = / \[.+\] \| DLsite$/;
const RELEASE_PATTERN = /\d{4}-\d{2}-\d{2}/;
const defaultNVA = { id: nameToUUID('N/A'), name: 'N/A' };
const localeMap = { 'en-us': 'en_US', 'ja-jp': 'ja_JP', 'zh-cn': 'zh_CN', 'zh-tw': 'zh_TW' };

function idToCode(id) {
  const value = String(id).replace(/^RJ/i, '');
  return `RJ${value.padStart(value.length > 6 ? 8 : 6, '0')}`;
}

function circleCodeToId(code) {
  const match = /^(RG|BG|VG)(\d+)$/i.exec(String(code || ''));
  if (!match) throw new Error(`Unknown DLsite circle code: ${code}`);
  const typeOffsets = { RG: 0, BG: 1000000000, VG: 2000000000 };
  return typeOffsets[match[1].toUpperCase()] + parseInt(match[2], 10);
}

function getLocale(language) {
  return localeMap[language] || localeMap[config.tagLanguage] || 'en_US';
}

async function fetchDlsiteJson(url, locale) {
  const response = await axios.retryGet(url, {
    retry: {},
    headers: { cookie: `locale=${locale}`, 'accept-language': locale.replace('_', '-') }
  });
  return response.data;
}

async function fetchStaticData(code, locale) {
  const data = await fetchDlsiteJson(`https://www.dlsite.com/maniax/api/=/product.json?workno=${code}&locale=${locale}`, locale);
  if (!Array.isArray(data) || !data[0] || typeof data[0] !== 'object') {
    throw new Error(`Invalid DLsite static metadata response for ${code}.`);
  }
  return data[0];
}

async function fetchDynamicData(code) {
  const locale = getLocale();
  const data = await fetchDlsiteJson(`https://www.dlsite.com/maniax-touch/product/info/ajax?product_id=${code}&locale=${locale}`, locale);
  const work = data && data[code];
  if (!work || typeof work !== 'object' || Object.keys(work).length === 0) {
    throw new Error(`DLsite dynamic metadata for ${code} is missing.`);
  }
  return work;
}

function parseStaticMetadata(data, id) {
  const creators = data.creaters || data.creators || {};
  const voiceActors = Array.isArray(creators) ? [] : (creators.voice_by || []);
  const releaseMatch = RELEASE_PATTERN.exec(data.regist_date || data.update_date || '');
  const work = {
    id,
    title: String(data.product_name || data.work_name || '').replace(TITLE_PATTERN, ''),
    tags: (data.genres || []).map(tag => ({ id: parseInt(tag.id, 10), name: tag.name })),
    vas: voiceActors.filter(va => va && va.name).map(va => ({ id: nameToUUID(va.name), name: va.name })),
    circle: { id: circleCodeToId(data.maker_id), name: data.maker_name || '' },
    nsfw: Number(data.age_category) === 3,
    release: releaseMatch ? releaseMatch[0] : ''
  };
  if (data.series_id && data.series_name) {
    const seriesId = parseInt(String(data.series_id).replace(/^SRI/i, ''), 10);
    if (Number.isFinite(seriesId)) work.series = { id: seriesId, name: data.series_name };
  }
  if (!work.vas.length) work.vas = [defaultNVA];
  return work;
}

function parseJsonLdMetadata(html, id) {
  const $ = cheerio.load(html);
  const product = $('script[type="application/ld+json"]').map((index, element) => {
    try {
      return JSON.parse($(element).html());
    } catch (err) {
      return null;
    }
  }).get().find(item => item && item['@type'] === 'Product');
  if (!product || !product.name || !product.brand || !product.brand.url) {
    throw new Error('Could not parse basic metadata from DLsite work page.');
  }
  const circleCode = /(RG|BG|VG)\d+/i.exec(product.brand.url);
  if (!circleCode) throw new Error('Could not parse the circle from DLsite work page.');
  return {
    id,
    title: String(product.name).replace(TITLE_PATTERN, ''),
    tags: [],
    vas: [defaultNVA],
    circle: { id: circleCodeToId(circleCode[0]), name: product.brand.name || '' },
    nsfw: Boolean(product.hasAdultConsideration),
    release: '',
    price: product.offers && product.offers.price ? Number(product.offers.price) : 0
  };
}

async function scrapeStaticWorkMetadataFromDLsite(id, language) {
  const code = idToCode(id);
  const locale = getLocale(language);
  try {
    return parseStaticMetadata(await fetchStaticData(code, locale), id);
  } catch (apiError) {
    const url = `https://www.dlsite.com/maniax/work/=/product_id/${code}.html?locale=${locale}`;
    try {
      const response = await axios.retryGet(url, {
        retry: {},
        headers: { cookie: `locale=${locale}`, 'accept-language': locale.replace('_', '-') }
      });
      console.warn(`[${code}] JSON metadata unavailable; using page metadata: ${apiError.message}`);
      return parseJsonLdMetadata(response.data, id);
    } catch (htmlError) {
      throw new Error(`DLsite metadata request failed for ${code}: ${apiError.message}; page fallback: ${htmlError.message}`);
    }
  }
}

async function scrapeDynamicWorkMetadataFromDLsite(id) {
  const code = idToCode(id);
  console.log(`-> [${code}] Fetching dynamic metadata from DLsite...`);
  try {
    const data = await fetchDynamicData(code);
    const releaseMatch = RELEASE_PATTERN.exec(data.regist_date || '');
    return {
      dl_count: data.dl_count == null ? '0' : String(data.dl_count),
      rate_average_2dp: data.rate_average_2dp || 0,
      rate_count: data.rate_count || 0,
      rate_count_detail: data.rate_count_detail || [],
      review_count: data.review_count || 0,
      price: data.price || 0,
      rank: Array.isArray(data.rank) && data.rank.length ? data.rank : undefined,
      ...(releaseMatch ? { release: releaseMatch[0] } : {})
    };
  } catch (err) {
    console.warn(`[${code}] Dynamic metadata unavailable; continuing with static metadata: ${err.message}`);
    return { dl_count: '0', rate_average_2dp: 0, rate_count: 0, rate_count_detail: [], review_count: 0, price: 0 };
  }
}

async function scrapeWorkMetadataFromDLsite(id, language) {
  const [staticData, dynamicData] = await Promise.all([
    scrapeStaticWorkMetadataFromDLsite(id, language),
    scrapeDynamicWorkMetadataFromDLsite(id)
  ]);
  return Object.assign({}, staticData, dynamicData, { price: dynamicData.price || staticData.price || 0 });
}

module.exports = { scrapeWorkMetadataFromDLsite, scrapeDynamicWorkMetadataFromDLsite };
