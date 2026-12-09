import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SEEN_FILE_NAME = process.env.SEEN_FILE_NAME || 'seen_posts.json';
const RUN_MODE = process.env.RUN_MODE || 'FILTER'; // RUN_MODE 환경변수 수용

const SEEN_FILE = path.resolve(__dirname, '..', SEEN_FILE_NAME);
const FILTER_FILE = path.resolve(__dirname, '..', 'filter_config.json');

const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const BOARDS = [
  { name: '산악완성차 중고장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET1', section: 'MARKET1' },
  { name: '산악프레임 중고장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET2', section: 'MARKET2' },
  { name: '산악 샥포크 중고장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET3', section: 'MARKET3' },
  { name: '산악부속 중고장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET4', section: 'MARKET4' },
  { name: '전기자전거 완성차장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET21', section: 'MARKET21' },
  { name: '전기자전거 부품장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET24', section: 'MARKET24' },
  { name: '미니벨로 완성차장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET31', section: 'MARKET31' },
  { name: '미니벨로 부품장터', url: 'https://bikesell.co.kr/site/board/list.asp?doltop=MARKET&dolsection=MARKET34', section: 'MARKET34' }
];

function loadLastSeenIds() {
  if (fs.existsSync(SEEN_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
      if (!Array.isArray(data) && typeof data === 'object') {
        return data;
      }
    } catch (e) {
      console.error(`[WARN] ${SEEN_FILE_NAME} 읽기 오류. 새로 생성합니다.`);
    }
  }
  return {};
}

function saveLastSeenIds(lastSeenMap) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify(lastSeenMap, null, 2), 'utf8');
  console.log(`[SYSTEM] 게시판별 최신 번호 저장 완료 (${SEEN_FILE_NAME})`);
}

function loadFilterConfig() {
  if (RUN_MODE === 'ALL') {
    console.log('[SYSTEM] 무필터(전체 매물 수집) 모드 가동');
    return { isFilterMode: false, KEYWORDS: [], WRITERS: [] };
  }

  if (fs.existsSync(FILTER_FILE)) {
    try {
      const raw = fs.readFileSync(FILTER_FILE, 'utf8');
      const config = JSON.parse(raw);
      console.log(`[SYSTEM] 필터 모드 가동 (키워드: ${config.KEYWORDS?.length || 0}개, 작성자: ${config.WRITERS?.length || 0}명)`);
      return {
        isFilterMode: true,
        KEYWORDS: config.KEYWORDS || [],
        WRITERS: config.WRITERS || []
      };
    } catch (e) {
      console.error('[ERROR] filter_config.json 읽기 오류:', e.message);
    }
  }

  console.log('[WARN] filter_config.json 부재로 무필터 모드로 전환');
  return { isFilterMode: false, KEYWORDS: [], WRITERS: [] };
}

function isWithinTwoDays(dateString) {
  if (!dateString) return true;
  const postDate = new Date(dateString);
  const now = new Date();
  const diffTime = Math.abs(now - postDate);
  const diffDays = diffTime / (1000 * 60 * 60 * 24);
  return diffDays <= 2;
}

function tgRequest(method, bodyObj) {
  return new Promise((resolve) => {
    if (!TELEGRAM_TOKEN) return resolve(null);

    const payload = JSON.stringify(bodyObj || {});
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${TELEGRAM_TOKEN}/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    const req = https.request(options, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', (e) => {
      console.error(`[TELEGRAM ERROR:${method}]`, e.message);
      resolve(null);
    });
    req.setTimeout(12000, () => {
      req.destroy();
      resolve(null);
    });
    req.write(payload);
    req.end();
  });
}

async function sendTelegramMessage(text, extra = {}) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log('[TELEGRAM SKIPPED] 토큰 또는 Chat ID 미설정');
    console.log(text);
    return null;
  }

  return tgRequest('sendMessage', {
    chat_id: TELEGRAM_CHAT_ID,
    text: text,
    parse_mode: 'Markdown',
    disable_web_page_preview: true,
    ...extra
  });
}

async function drainTelegramOffset() {
  const res = await tgRequest('getUpdates', { offset: -1, limit: 1, timeout: 0 });
  if (res && res.ok && Array.isArray(res.result) && res.result.length > 0) {
    return res.result[res.result.length - 1].update_id + 1;
  }
  return 0;
}

async function waitAndCheckAck(offset, ackData, waitSeconds = 5) {
  const res = await tgRequest('getUpdates', {
    offset: offset || undefined,
    timeout: waitSeconds,
    allowed_updates: ['callback_query', 'message']
  });
  if (!res) {
    await new Promise(r => setTimeout(r, waitSeconds * 1000));
    return { acknowledged: false, nextOffset: offset };
  }
  let nextOffset = offset;
  let acknowledged = false;

  if (res && res.ok && Array.isArray(res.result)) {
    for (const u of res.result) {
      nextOffset = u.update_id + 1;
      const cb = u.callback_query;
      if (cb && String(cb.message?.chat?.id || cb.from?.id || '') === String(TELEGRAM_CHAT_ID)) {
        if (cb.data === ackData || (cb.data || '').startsWith('ack_')) {
          await tgRequest('answerCallbackQuery', {
            callback_query_id: cb.id,
            text: '확인이 완료되어 알림을 중지합니다.'
          });
          acknowledged = true;
        }
      }
      const msg = u.message;
      if (msg && String(msg.chat?.id || '') === String(TELEGRAM_CHAT_ID)) {
        const txt = (msg.text || '').trim().toLowerCase();
        if (txt === '확인' || txt === '/확인' || txt === 'ok' || txt === 'stop') {
          acknowledged = true;
        }
      }
    }
  }
  return { acknowledged, nextOffset };
}

async function sendUrgentSpecialAlerts(specialItems) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID || specialItems.length === 0) return;

  const runId = Date.now().toString(36);
  const ackData = `ack_${runId}`;
  const maxAttempts = 36; // 5초 간격 최대 3분 (GitHub Actions 5분 제한 내 안전 종료)
  let offset = await drainTelegramOffset();

  const header = `🚨🚨 [지정 작성자 새 글 긴급 알림] (${specialItems.length}건)\n━━━━━━━━━━━━━━━━━━\n`;
  let body = '';
  specialItems.forEach((item, idx) => {
    body += `${idx + 1}. [${item.boardName}] ${item.title}\n`;
    body += `👤 작성자: ${item.writer} (${item.reason})\n`;
    body += `🔗 [📱모바일](${item.mobileUrl}) / [💻PC](${item.pcUrl})\n\n`;
  });

  const replyMarkup = {
    inline_keyboard: [[{ text: '✅ 확인 완료 (알림 중지)', callback_data: ackData }]]
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await sendTelegramMessage(
      `${header}${body}🔔 알림 #${attempt}/${maxAttempts} (확인 버튼 또는 "확인" 입력 시 중지)`,
      { reply_markup: replyMarkup }
    );

    const { acknowledged, nextOffset } = await waitAndCheckAck(offset, ackData, 5);
    offset = nextOffset;
    if (acknowledged) {
      await sendTelegramMessage('✅ 확인 완료! 지정 작성자 5초 반복 알림을 중지했습니다.');
      console.log(`[TELEGRAM] 사용자 확인 완료 (${attempt}회차)`);
      return;
    }
  }

  await sendTelegramMessage('⏰ 최대 대기 시간(3분)이 지나 지정 작성자 반복 알림을 자동 종료합니다.');
  console.log('[TELEGRAM] 3분 타임아웃으로 반복 알림 종료');
}

async function run() {
  console.log('====================================================');
  console.log(`[START] 바이크셀 8개 통합 장터 구동 엔진 (${SEEN_FILE_NAME} / ${RUN_MODE})`);
  console.log('====================================================');

  const lastSeenMap = loadLastSeenIds();
  const filterConfig = loadFilterConfig();

  let browser;

  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    const page = await context.newPage();
    const boardMatches = {};

    for (const board of BOARDS) {
      console.log(`\n----------------------------------------------------`);
      console.log(`[진입] ${board.name}`);

      try {
        const response = await page.goto(board.url, { waitUntil: 'domcontentloaded', timeout: 15000 });

        const pageData = await page.evaluate(() => {
          const fullText = document.body.innerText;
          const linkMap = {};
          
          const links = Array.from(document.querySelectorAll('a[href*="content.asp"]'));
          links.forEach(a => {
            if (a.querySelector('strike, STRIKE')) return;

            const href = a.getAttribute('href') || '';
            const match = href.match(/dolseq=(\d+)/i);
            const title = a.innerText.trim();
            if (match && title) {
              linkMap[title] = match[1];
            }
          });

          return { fullText, linkMap };
        });

        const regex = /▒\s*([^\n\[]+?)\s*(\[\s*\d+\s*\])\s*(\d+)\s*([a-zA-Z0-9_-]+)\s*(\d{4}-\d{2}-\d{2})/g;
        const posts = [];
        let match;

        while ((match = regex.exec(pageData.fullText)) !== null) {
          const rawTitle = match[1].trim();
          const replyCount = match[2].trim();
          const writer = match[4].trim();
          const date = match[5].trim();
          
          const rawId = pageData.linkMap[rawTitle];
          if (!rawId) continue;

          const id = parseInt(rawId, 10);
          posts.push({ id, title: rawTitle, replyCount, writer, date });
        }

        console.log(` └ [파싱 정제] 총 ${posts.length}개 유효 매물 감지`);

        const lastSeenId = lastSeenMap[board.section] || 0;
        let maxIdInBoard = lastSeenId;

        posts.forEach(post => {
          if (post.id > maxIdInBoard) {
            maxIdInBoard = post.id;
          }

          if (lastSeenId > 0 && post.id <= lastSeenId) return;

          if (!isWithinTwoDays(post.date)) return;

          let isMatch = false;
          let reason = '정기 스캔';
          let isSpecial = false;

          if (filterConfig.isFilterMode) {
            const matchedKeyword = filterConfig.KEYWORDS.find(kw =>
              post.title.toLowerCase().includes(kw.toLowerCase())
            );
            const matchedWriter = filterConfig.WRITERS.find(wr =>
              wr && post.writer.toLowerCase().includes(wr.toLowerCase())
            );

            if (matchedWriter) {
              reason = `지정게시자 [${matchedWriter}]`;
              isSpecial = true;
              isMatch = true;
            } else if (matchedKeyword) {
              reason = `키워드 [${matchedKeyword}]`;
              isMatch = true;
            }
          } else {
            isMatch = true;
          }

          if (isMatch) {
            if (!boardMatches[board.name]) {
              boardMatches[board.name] = [];
            }

            const mobileUrl = `https://bikesell.co.kr/SITE/M/content.asp?doltop=MARKET&dolsection=${board.section}&dolseq=${post.id}`;
            const pcUrl = `https://bikesell.co.kr/site/board/content.asp?doltop=MARKET&dolsection=${board.section}&dolseq=${post.id}`;

            boardMatches[board.name].push({
              id: post.id,
              title: `${post.title}${post.replyCount}`,
              writer: post.writer,
              reason: reason,
              isSpecial: isSpecial,
              mobileUrl: mobileUrl,
              pcUrl: pcUrl
            });
          }
        });

        lastSeenMap[board.section] = maxIdInBoard;

      } catch (err) {
        console.error(` └ [실패] 연결 오류:`, err.message);
      }
    }

    saveLastSeenIds(lastSeenMap);

    const boardNames = Object.keys(boardMatches);
    const specialItems = [];
    if (boardNames.length > 0) {
      for (const boardName of boardNames) {
        const items = boardMatches[boardName];
        items.forEach(item => {
          if (item.isSpecial) specialItems.push({ ...item, boardName });
        });
        
        const hasSpecialInBoard = items.some(item => item.isSpecial);
        const headerIcon = filterConfig.isFilterMode 
          ? (hasSpecialInBoard ? '🚨🚨 ' : '')
          : '📦 ';
        const headerTitle = filterConfig.isFilterMode ? '✨ 필터 매칭 결과' : '🕒 정기검색 결과';

        let message = `${headerIcon}[${boardName}] ${headerTitle} (총 ${items.length}건)\n━━━━━━━━━━━━━━━━━━\n`;
        
        items.forEach((item, index) => {
          const specialBadge = item.isSpecial ? ' 🚨[특이게시자]' : '';
          message += `${index + 1}. ${item.title}${specialBadge}\n`;
          if (item.writer) message += `👤 작성자: ${item.writer}\n`;
          message += `🛠️ 참고: ${item.reason}\n`;
          message += `🔗 링크: [📱모바일](${item.mobileUrl}) / [💻PC](${item.pcUrl})\n\n`;
        });

        message += `━━━━━━━━━━━━━━━━━━`;

        await sendTelegramMessage(message);
      }

      if (specialItems.length > 0) {
        await sendUrgentSpecialAlerts(specialItems);
      }
    } else {
      console.log('\n[INFO] 변동 사항 및 새 글이 없습니다.');
    }

  } catch (globalErr) {
    console.error('[CRITICAL] 예외 발생:', globalErr.message);
  } finally {
    if (browser) await browser.close();
    console.log('[SYSTEM] 프로세스를 정상 종료합니다.');
    process.exit(0);
  }
}

run();
