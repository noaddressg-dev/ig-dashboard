// scripts/fetch-instagram-posts.js
// 게시물 목록과 각 게시물의 실적(도달, 조회, 저장, 공유, 좋아요, 댓글, 팔로우 기여)을 가져와
// data/instagram-posts.json에 "누적" 저장합니다.
//
//  - 기본 동작: 최근 30일 게시물의 실적을 새로 가져와 갱신합니다.
//    30일이 지난 게시물은 마지막으로 저장된 값을 그대로 보관합니다. (삭제하지 않아요)
//  - 과거 게시물 채우기: 환경변수 POSTS_DAYS_BACK(예: 365)을 주면 그만큼 거슬러 올라가 가져옵니다.
//  - 새로 가져온 값이 비어 있으면(null) 기존에 저장된 값을 덮어쓰지 않습니다.
//    광고 정보(ad_*)는 이 스크립트가 건드리지 않고, fetch-ad-spend.js가 채웁니다.

const fs = require("fs");
const path = require("path");

const ACCESS_TOKEN = process.env.IG_ACCESS_TOKEN;
const IG_USER_ID = process.env.IG_USER_ID;
const API_VERSION = "v22.0";
const DATA_FILE = path.join(__dirname, "..", "data", "instagram-posts.json");

const parsedDays = parseInt(process.env.POSTS_DAYS_BACK || "", 10);
const DAYS_BACK = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 30;

// 요청 한도(rate limit)에 걸렸을 때 오는 오류 코드들
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80006]);

if (!ACCESS_TOKEN || !IG_USER_ID) {
  console.error("IG_ACCESS_TOKEN 또는 IG_USER_ID 환경변수가 없습니다.");
  process.exit(1);
}

class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const isRateLimit = (e) => e instanceof ApiError && RATE_LIMIT_CODES.has(Number(e.code));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url) {
  const res = await fetch(url);
  const json = await res.json();
  if (json.error) {
    throw new ApiError(`Instagram API 오류: ${json.error.message} (code ${json.error.code})`, json.error.code);
  }
  return json;
}

// 게시물 목록 가져오기 (최신순, 페이지네이션 포함, DAYS_BACK보다 오래된 게시물이 나오면 중단)
async function getRecentMedia() {
  const cutoff = Date.now() - DAYS_BACK * 24 * 60 * 60 * 1000;
  const fields = "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count";
  let url = `https://graph.instagram.com/${API_VERSION}/${IG_USER_ID}/media?fields=${fields}&limit=50&access_token=${ACCESS_TOKEN}`;

  const results = [];
  let page = 0;

  while (url && page < 100) {
    const json = await fetchJson(url);
    for (const item of json.data || []) {
      if (new Date(item.timestamp).getTime() < cutoff) {
        return results;
      }
      results.push(item);
    }
    url = json.paging?.next || null;
    page++;
  }
  return results;
}

// 게시물 종류에 따라 사용 가능한 인사이트 지표가 달라서, 넓은 세트로 시도하고
// 실패하면 더 작은 세트로 재시도합니다.
// 참고: follows(팔로우 기여) 지표는 릴스에는 제공되지 않고, 사진/캐러셀(FEED)에만 제공돼요.
async function getMediaInsights(mediaId, mediaProductType) {
  const metricSets =
    mediaProductType === "REELS"
      ? [
          ["reach", "saved", "shares", "views"],
          ["reach", "saved", "shares"],
          ["reach", "saved"],
          ["reach"],
        ]
      : [
          ["reach", "saved", "shares", "follows", "views"],
          ["reach", "saved", "shares", "follows"],
          ["reach", "saved", "follows"],
          ["reach", "follows"],
          ["reach"],
        ];

  for (const metrics of metricSets) {
    try {
      const url = `https://graph.instagram.com/${API_VERSION}/${mediaId}/insights?metric=${metrics.join(
        ","
      )}&access_token=${ACCESS_TOKEN}`;
      const json = await fetchJson(url);
      const map = {};
      for (const item of json.data || []) {
        map[item.name] = item.values?.[0]?.value ?? null;
      }
      return map;
    } catch (e) {
      // 요청 한도 오류는 지표 세트를 바꿔도 소용없으니 바로 위로 올려보냅니다.
      if (isRateLimit(e)) throw e;
      // 그 외에는 이 지표 세트가 안 맞는 것이니 더 작은 세트로 재시도
      continue;
    }
  }
  return {};
}

function loadExisting() {
  if (!fs.existsSync(DATA_FILE)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  } catch (e) {
    // 누적 데이터를 실수로 덮어쓰지 않도록, 읽지 못하면 멈춥니다.
    throw new Error(`기존 ${path.basename(DATA_FILE)}를 읽지 못했어요 (${e.message}). 파일 내용을 확인해주세요.`);
  }
  return Array.isArray(parsed) ? parsed.filter((p) => p && p.id) : [];
}

// 새 값이 있으면 덮어쓰고, 비어 있으면 기존 값을 유지합니다.
function mergePost(old = {}, next) {
  const merged = { ...old };
  for (const [key, value] of Object.entries(next)) {
    if (value !== null && value !== undefined) {
      merged[key] = value;
    } else if (!(key in merged)) {
      merged[key] = null;
    }
  }
  return merged;
}

async function main() {
  console.log(`최근 ${DAYS_BACK}일 게시물 실적 수집 시작...`);

  const existing = loadExisting();
  const mediaList = await getRecentMedia();
  console.log(`${mediaList.length}개 게시물 발견 (기존 저장: ${existing.length}개)`);

  const fresh = [];
  for (const media of mediaList) {
    let insights;
    try {
      insights = await getMediaInsights(media.id, media.media_product_type);
    } catch (e) {
      if (isRateLimit(e)) {
        console.warn(
          `요청 한도에 도달해서 ${fresh.length}/${mediaList.length}개까지만 갱신하고 멈춥니다. ` +
            `나머지는 다음 실행 때 채워집니다. (${e.message})`
        );
        break;
      }
      throw e;
    }

    fresh.push({
      id: media.id,
      caption: (media.caption || "").slice(0, 80), // 너무 길면 잘라서 저장
      media_type: media.media_type,
      media_product_type: media.media_product_type,
      timestamp: media.timestamp,
      permalink: media.permalink,
      like_count: media.like_count ?? null,
      comments_count: media.comments_count ?? null,
      reach: insights.reach ?? null,
      views: insights.views ?? null,
      saved: insights.saved ?? null,
      shares: insights.shares ?? null,
      plays: insights.plays ?? null,
      follows: insights.follows ?? null,
    });

    // 과거 게시물을 한꺼번에 채울 때는 요청 한도에 걸리지 않도록 천천히 호출합니다.
    if (DAYS_BACK > 30) await sleep(300);
  }

  const byId = new Map(existing.map((p) => [p.id, p]));
  let added = 0;
  for (const post of fresh) {
    if (!byId.has(post.id)) added++;
    byId.set(post.id, mergePost(byId.get(post.id), post));
  }

  const posts = [...byId.values()].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(posts, null, 2));

  console.log(`저장 완료: 전체 ${posts.length}개 (이번에 갱신 ${fresh.length}개, 새로 추가 ${added}개)`);
}

main().catch((err) => {
  console.error("수집 실패:", err.message);
  process.exit(1);
});
