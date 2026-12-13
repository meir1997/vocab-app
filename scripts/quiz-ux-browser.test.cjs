// Run with: node scripts/quiz-ux-browser.test.cjs
// This exercises the production DOM. Offline transport and account sync have
// separate browser suites; this suite blocks them to keep UX checks isolated.
'use strict';

const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const server = http.createServer((request, response) => {
  const requested = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    .replace(/^\/vocab-app(?:\/|$)/, '/');
  const file = path.resolve(root, '.' + (requested.endsWith('/') ? requested + 'index.html' : requested));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404).end();
    return;
  }
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json', '.css': 'text/css' };
  response.setHeader('Content-Type', (types[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8');
  response.end(fs.readFileSync(file));
});

let browser;
let base;

async function newPage(viewport = { width: 390, height: 844 }, { stallDetails = false } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
  await context.addInitScript(() => { try { localStorage.setItem('fw.onboarded', '1'); } catch {} }); // returning user: skip first-run onboarding
  const stalledRoutes = [];
  await context.route('**/firebase-config.js', route => route.fulfill({ body: '', contentType: 'application/javascript' }));
  await context.route('https://www.gstatic.com/**', route => route.fulfill({ body: '', contentType: 'application/javascript' }));
  if (stallDetails) await context.route('**/details.json', route => { stalledRoutes.push(route); });
  const page = await context.newPage();
  await page.goto(base);
  await page.waitForFunction(() => vocab.length > 9000 && typeof VocabQuiz !== 'undefined');
  return { page, context, stalledRoutes };
}

async function stalledDetailsDoNotBlockPractice() {
  const { page, context, stalledRoutes } = await newPage(undefined, { stallDetails: true });
  try {
    assert.equal(await page.evaluate(() => readJSON(K.vocab, []).length > 9000), true, 'vocabulary is cached before reopening');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => vocab.length > 9000);
    assert.equal(await page.evaluate(() => Object.keys(wordDetails).length), 0, 'detail responses are still stalled');
    const startedAt = Date.now();
    await page.locator('#startBtn').click();
    await page.locator('#quizCard').waitFor({ state: 'visible', timeout: 3000 });
    assert.ok(Date.now() - startedAt < 3000, 'cached practice starts within three seconds despite a hung detail request');
    assert.equal(await page.locator('.answer').count(), 4, 'fallback still renders four safe choices');
  } finally {
    await Promise.all(stalledRoutes.map(route => route.abort().catch(() => {})));
    await context.close();
  }
  console.log('PASS cached practice starts with a stalled details request');
}

async function seedQuestion(page, mode, words = ['right', 'run', 'light']) {
  await page.evaluate(({ mode, words }) => {
    settings.mode = mode;
    progress = {};
    stats = { days: {}, attempts: 0, correct: 0 };
    bands = { current: 1, recent: [], thousandRecent: [] };
    session = { queue: words.map(word => vocab.find(item => item.w === word)), index: 0, correct: 0, wrong: 0, active: true };
    locked = false;
    document.getElementById('practiceHome').classList.add('hidden');
    document.getElementById('summary').classList.add('hidden');
    document.getElementById('quizCard').classList.remove('hidden');
    showQuestion();
  }, { mode, words });
}

async function chooseAnswer(page, correct) {
  await page.evaluate(correct => {
    const button = [...document.querySelectorAll('.answer')]
      .find(button => button.dataset.correct === String(correct));
    if (!button) throw new Error('Expected answer option was not rendered');
    button.click();
  }, correct);
}

async function assertCorrection(page) {
  const feedback = page.locator('#answerFeedback');
  await feedback.waitFor({ state: 'visible' });
  assert.match(await feedback.innerText(), /[\u05d0-\u05ea]/, 'correction includes Hebrew');
  const meaning = await page.evaluate(() => VocabQuiz.getWordContent(session.queue[session.index], null).meaning);
  assert.ok((await feedback.innerText()).includes(meaning), 'correction includes the intended Hebrew translation');
  const visibleMeaningCount = await page.locator('#quizCard').evaluate((card, meaning) =>
    [...card.querySelectorAll('*')].filter(element =>
      element.children.length === 0 && element.checkVisibility() && element.textContent.trim() === meaning
    ).length, meaning);
  assert.equal(visibleMeaningCount, 1, 'correction shows the Hebrew answer exactly once in every mode');
  const example = feedback.locator('.example-text[lang="en"]');
  assert.ok(await example.count(), 'correction has an English example with its language marked');
  assert.match(await example.first().innerText(), /[A-Za-z].*[.!?]/, 'correction contains a sentence');
  assert.equal(await page.locator('#nextBtn').isVisible(), true, 'wrong answer waits for explicit continuation');
  await page.waitForTimeout(1950);
  assert.equal(await page.evaluate(() => session.index), 0, 'correction remains visible past the old advance timer');
  const reviewLayout = await page.evaluate(() => {
    const feedback = document.getElementById('answerFeedback').getBoundingClientRect();
    const next = document.getElementById('nextBtn').getBoundingClientRect();
    const navTop = document.querySelector('.tabbar').getBoundingClientRect().top;
    return { feedbackTop: feedback.top, feedbackBottom: feedback.bottom, nextTop: next.top, nextBottom: next.bottom, navTop };
  });
  assert.ok(reviewLayout.feedbackTop >= 0 && reviewLayout.feedbackBottom <= reviewLayout.navTop + 1,
    'mobile correction fits above the fixed navigation');
  assert.ok(reviewLayout.nextTop >= 0 && reviewLayout.nextBottom <= reviewLayout.navTop + 1,
    'mobile Continue button fits above the fixed navigation');
  await page.evaluate(() => {
    document.getElementById('dontKnowBtn').click();
    document.getElementById('typingCheck').click();
  });
  assert.deepEqual(await page.evaluate(() => ({ attempts: stats.attempts, wrong: session.wrong, wordAttempts: progress.right.r + progress.right.w })),
    { attempts: 1, wrong: 1, wordAttempts: 1 }, 'duplicate actions do not record a second answer');
  await page.locator('#nextBtn').click();
  assert.equal(await page.evaluate(() => session.index), 1);
  assert.equal(await feedback.isVisible(), false, 'next question clears correction');
}

async function feedbackAndContinuation() {
  for (const mode of ['choice', 'reverse', 'typing']) {
    for (const unknown of [false, true]) {
      const { page, context } = await newPage();
      try {
        await seedQuestion(page, mode);
        if (unknown) await page.locator('#dontKnowBtn').click();
        else if (mode === 'typing') {
          await page.locator('#typingInput').fill('definitely incorrect');
          await page.locator('#typingCheck').click();
        } else await chooseAnswer(page, false);
        await assertCorrection(page);

        if (mode === 'typing') {
          await page.locator('#typingInput').fill('run');
          await page.locator('#typingCheck').click();
        } else await chooseAnswer(page, true);
        await page.waitForFunction(() => session.index === 2, null, { timeout: 3000 });
        assert.deepEqual(await page.evaluate(() => ({ attempts: stats.attempts, correct: session.correct })),
          { attempts: 2, correct: 1 }, 'correct answer still records once and advances automatically');
      } finally { await context.close(); }
    }
  }
  console.log('PASS wrong answers and unknown answers in all three modes, durable correction, single recording, correct-answer advance');
}

async function unambiguousChoicesAndContext() {
  const { page, context } = await newPage();
  try {
    const result = await page.evaluate(() => {
      const entries = [
        { r: 1, w: 'dog', t: 'כלב' },
        { r: 2, w: 'hound', t: 'כֶּלֶב' },
        { r: 3, w: 'canine', t: 'כלב' },
        { r: 4, w: 'cat', t: 'חתול' },
        { r: 5, w: 'table', t: 'שולחן' },
        { r: 6, w: 'chair', t: 'כיסא' },
        { r: 7, w: 'feline', t: 'חָתוּל' }
      ];
      const details = { 1: { s: ['hound', 'canine'] } };
      const forward = VocabQuiz.buildChoices(entries[0], entries, 'choice', details, () => 0.5);
      const reverse = VocabQuiz.buildChoices(entries[0], entries, 'reverse', details, () => 0.5);
      const item = vocab.find(item => item.w === 'right');
      return { forward, reverse, context: VocabQuiz.getPromptContext(item, 'choice', null), content: VocabQuiz.getWordContent(item, null) };
    });
    assert.equal(result.forward.length, 4);
    assert.equal(result.reverse.length, 4);
    for (const options of [result.forward, result.reverse]) {
      assert.equal(options.filter(choice => choice.correct).length, 1);
      assert.equal(new Set(options.map(choice => choice.label.normalize('NFD').replace(/[\u0591-\u05c7]/g, ''))).size, 4,
        'niqqud variants cannot produce duplicate visible answers');
    }
    assert.equal(result.reverse.some(choice => ['hound', 'canine'].includes(choice.label)), false,
      'reverse choices exclude English alternatives for the same Hebrew meaning');
    assert.ok(result.context, 'multi-meaning prompt includes a sense context');
    assert.match(result.content.meaning, /[\u05d0-\u05ea]/);
    assert.match(result.content.example, /right/i);
    assert.doesNotMatch(result.content.example, /I am right/i, 'directional right uses a matching example');
    await seedQuestion(page, 'choice');
    assert.ok(await page.locator('#questionContext').innerText(), 'sense context is visible in the quiz');
  } finally { await context.close(); }
  console.log('PASS normalized duplicate and shared-meaning distractors, contextual prompts, matching example');
}

async function simpleWordCardAndLongWords() {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }, { width: 320, height: 812 }]) {
    const { page, context } = await newPage(viewport);
    try {
      await seedQuestion(page, 'choice', ['right', 'incomprehensible']);
      await page.locator('#detailBtn').click();
      await page.locator('#detailBody .example-text').waitFor({ state: 'visible' });
      const card = await page.locator('#detailBody').evaluate(body => ({
        firstSectionHasExample: !!body.querySelector('section')?.querySelector('.example-text'),
        extras: [...body.querySelectorAll('details')].map(extra => ({ open: extra.open, summary: extra.querySelector('summary')?.textContent.trim() }))
      }));
      assert.equal(card.firstSectionHasExample, true, 'example is presented before optional reference material');
      assert.ok(card.extras.length, 'extra meanings and synonyms are available on demand');
      assert.ok(card.extras.every(extra => !extra.open && extra.summary), 'reference details start collapsed and labeled');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.evaluate(() => !!document.activeElement.closest('#detailSheet')), true, 'modal keeps keyboard focus inside the card');
      await page.keyboard.press('1');
      assert.equal(await page.evaluate(() => stats.attempts), 0, 'quiz shortcuts do not answer behind the card');
      await page.locator('#detailBody details summary').first().click();
      assert.equal(await page.locator('#detailBody details').first().evaluate(extra => extra.open), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'detailBtn', 'closing the card restores focus');

      await seedQuestion(page, 'choice', ["mother+'s"]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'long quiz word causes no horizontal overflow');
      await page.locator('#detailBtn').click();
      await page.waitForFunction(() => sheetOpen && !document.getElementById('detailBody').textContent.includes('טוען…'));
      assert.equal(await page.locator('#detailBody .example-text').count(), 0, 'unreviewed long-word example is omitted');
      assert.equal(await page.locator('#detailBody .detail-empty').count(), 0, 'omitted example leaves no placeholder');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'long word card fits the viewport');
      await page.locator('#detailClose').click();
      await seedQuestion(page, 'typing', ['right']);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'typing controls fit the viewport');
    } finally { await context.close(); }
  }
  console.log('PASS main example first, collapsed reference material, card focus, desktop/390px/320px long-word containment');
}

// Flashcard word wrap (user report, 26.10): on iPhone the card front broke
// "gamekeeper" as gamekeepe/r. overflow-wrap:anywhere wrapped the word before
// scrollWidth could overflow, so the shrink loop never ran. The card word must
// be measured unwrapped (like fitWord) and fitted on one line at phone widths.
async function flashcardWordStaysOneLine() {
  for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    const { page, context } = await newPage(viewport);
    try {
      for (const word of ['incomprehensible', 'gamekeeper']) {
        // gamekeeper is a book word (user's exact report case), so clone a
        // regular entry and relabel it; the card path only needs w/r/t.
        await page.evaluate(word => {
          const item = { ...vocab.find(entry => entry.w === 'right'), w: word };
          settings.mode = 'cards';
          session = { queue: [item], index: 0, correct: 0, wrong: 0, active: true };
          locked = false;
          document.getElementById('practiceHome').classList.add('hidden');
          document.getElementById('summary').classList.add('hidden');
          document.getElementById('quizCard').classList.remove('hidden');
          showQuestion();
        }, word);
        await page.waitForFunction(w => document.getElementById('fcWord').textContent === w, word);
        const fitted = await page.locator('#fcWord').evaluate(el => {
          const cs = getComputedStyle(el);
          const face = el.parentElement;
          const fcs = getComputedStyle(face);
          const card = document.getElementById('flashcard');
          const range = document.createRange();
          range.selectNodeContents(el);
          const rect = range.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          return {
            whiteSpace: cs.whiteSpace,
            fontSize: parseFloat(cs.fontSize),
            lines: range.getClientRects().length,
            textWidth: rect.width,
            textLeft: rect.left, textRight: rect.right,
            cardLeft: cardRect.left, cardRight: cardRect.right,
            pad: parseFloat(cs.paddingLeft),
            faceContent: face.clientWidth - parseFloat(fcs.paddingLeft) - parseFloat(fcs.paddingRight)
          };
        });
        assert.equal(fitted.whiteSpace, 'nowrap', word + ': card word is measured without wrapping');
        assert.equal(fitted.lines, 1, word + ': card word stays on one line');
        assert.ok(fitted.textWidth + 2 * fitted.pad <= fitted.faceContent + 1, word + ': glyphs plus padding fit the card face content box (text ' + fitted.textWidth.toFixed(1) + 'px, pad ' + fitted.pad + 'px, box ' + fitted.faceContent.toFixed(1) + 'px)');
        assert.ok(fitted.textLeft >= fitted.cardLeft && fitted.textRight <= fitted.cardRight, word + ': glyphs stay inside the visible card');
        assert.ok(fitted.fontSize >= 16, word + ': fitted size stays at or above the 16px floor');
      }
    } finally { await context.close(); }
  }
  console.log('PASS flashcard words fit one line inside the content box at 390px and 320px (incl. gamekeeper report case)');
}

// A physical iPhone played the Web Audio tone but its speech engine was silent.
// Exercise the real bundled MP3, decoder and output graph, including book #163.
async function iphoneWordPlayback() {
  const { page, context } = await newPage();
  try {
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone) AppleWebKit' });
      window.deviceCalls = [];
      Object.defineProperty(window, 'speechSynthesis', { value: {
        getVoices: () => [], speak: u => window.deviceCalls.push(u.text), resume() {},
      } });
      window.played = [];
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.played.push({ seconds: this.buffer.duration,
          audible: this.buffer.getChannelData(0).some(x => Math.abs(x) > .1) });
        return start.apply(this, args);
      };
    });
    await seedQuestion(page, 'choice', ['rib', 'right']);
    await page.locator('#speakBtn').click();
    await page.waitForFunction(() => window.played.length === 1, null, { timeout: 5000 });
    const [first] = await page.evaluate(() => window.played);
    assert.ok(first.audible && first.seconds > .2 && first.seconds < 2);
    assert.deepEqual(await page.evaluate(() => window.deviceCalls), []);
    assert.equal(await page.evaluate(() => audioCtx.state), 'running');
    await page.evaluate(() => { speak('right'); speak('rib'); });
    await page.waitForFunction(() => window.played.length === 2);
    await page.waitForFunction(() => wordSource === null);
    assert.deepEqual(await page.evaluate(() => window.played), [first, first], 'only latest clip plays');
    await page.evaluate(() => { document.getElementById('speechTestBtn').click(); });
    await page.waitForFunction(() => window.played.length === 3);
    assert.match(await page.locator('#speechDiagnostics').textContent(), /word audio started.*phoenix/);
    assert.equal(await page.evaluate(() => stats.attempts), 0);
    await page.route('**/audio/v1/*.json', route => route.abort());
    await page.evaluate(() => { wordPacks.clear(); speak('rib'); });
    await page.waitForFunction(() => window.deviceCalls.length === 1);
    await page.evaluate(() => speak('He broke a rib in the fall.'));
    assert.deepEqual(await page.evaluate(() => window.deviceCalls), ['rib', 'He broke a rib in the fall.']);
    await page.unroute('**/audio/v1/*.json');
    await page.evaluate(() => speak('rib'));
    await page.waitForFunction(() => window.played.length === 4);
  } finally { await context.close(); }
  console.log('PASS iPhone word audio: real MP3, latest tap, settings, missing pack, sentence and retry');
}

// iPhone speaker regression (user reports, 26.10 and 18.11): iOS WebKit
// allows the first utterance only synchronously inside the tap. The app must
// speak immediately when the queue is idle; only an active utterance uses the
// cancel-delay-speak path, and rapid active taps debounce to the latest word.
async function speakerPlaysWord() {
  const { page, context } = await newPage();
  try {
    await seedQuestion(page, 'choice');
    await page.evaluate(() => {
      const calls = [];
      window.__speechCalls = calls;
      class FakeUtterance { constructor(text) { this.text = text; } }
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: FakeUtterance });
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: {
          speaking: false, pending: false,
          getVoices: () => [{ lang: 'en-US', name: 'Samantha' }],
          cancel: () => calls.push(['cancel', performance.now()]),
          speak: u => calls.push(['speak', performance.now(), u.text, u.lang, u.rate, u.voice && u.voice.name]),
          resume: () => calls.push(['resume', performance.now()]),
        },
      });
      Object.defineProperty(navigator, 'audioSession', { configurable: true, value: { type: 'auto', state: 'inactive' } });
    });

    // Idle queue: speak synchronously inside the tap. Playwright's click has
    // returned from the handler before this read; no timer wait is needed.
    await page.locator('#speakBtn').click();
    let calls = await page.evaluate(() => window.__speechCalls);
    assert.deepEqual(calls.map(c => c[0]), ['speak', 'resume'], 'idle tap speaks before any timer');
    assert.equal(calls[0][2], 'right', 'the shown word is spoken');
    assert.equal(calls[0][3], 'en-US');
    assert.equal(calls[0][5], 'Samantha', 'a fresh current English voice avoids both null-voice and stale-voice WebKit failures');
    assert.equal(await page.evaluate(() => navigator.audioSession.type), 'playback', 'tap promotes the page audio session when WebKit supports it');
    await page.waitForTimeout(120);
    calls = await page.evaluate(() => window.__speechCalls);
    assert.equal(calls.filter(c => c[0] === 'speak').length, 1, 'idle tap does not schedule a duplicate');

    // Active queue: cancel it, then delay the replacement so iOS does not
    // wedge on speak-synchronously-after-cancel.
    await page.evaluate(() => { speechSynthesis.speaking = true; });
    await page.locator('#speakBtn').click();
    await page.waitForTimeout(200);
    calls = await page.evaluate(() => window.__speechCalls);
    assert.deepEqual(calls.map(c => c[0]), ['speak', 'resume', 'cancel', 'speak', 'resume'], 'active speech is canceled before a delayed replacement');
    assert.ok(calls[3][1] - calls[2][1] >= 50, 'replacement speak is delayed after cancel (iOS WebKit wedging)');

    // Rapid double-tap while active: only the latest speak survives.
    await page.locator('#speakBtn').click();
    await page.locator('#speakBtn').click();
    await page.waitForTimeout(200);
    calls = await page.evaluate(() => window.__speechCalls);
    assert.equal(calls.filter(c => c[0] === 'speak').length, 3, 'rapid active taps debounce to one extra speak');
  } finally { await context.close(); }
  console.log('PASS speaker: idle tap speaks synchronously; active tap cancels, delays, resumes and debounces');
}

// Settings -> sound check is the physical-device evidence path for the
// remaining silent-iPhone report: it exposes WebKit queue state, voice count,
// audio-session state and utterance events without touching learning data.
async function speechDiagnosticsPanel() {
  const { page, context } = await newPage();
  try {
    await page.evaluate(() => {
      window.__speechCalls = [];
      class FakeUtterance { constructor(text) { this.text = text; } }
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: FakeUtterance });
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: {
          speaking: false, pending: false, paused: false,
          getVoices: () => [{ lang: 'en-US', name: 'Samantha' }],
          cancel: () => {},
          speak: u => {
            window.__speechCalls.push([u.text, u.lang, u.rate, u.voice]);
            setTimeout(() => u.onstart && u.onstart(), 0);
            setTimeout(() => u.onend && u.onend(), 10);
          },
          resume: () => {},
        },
      });
      Object.defineProperty(navigator, 'audioSession', { configurable: true, value: { type: 'auto', state: 'inactive' } });
      window.__audioResumes = 0;
      class FakeAudioContext {
        constructor() { this.state = 'interrupted'; this.currentTime = 0; this.destination = {}; }
        createOscillator() { return { type: '', frequency: { value: 0 }, connect: node => node, start: () => {}, stop: () => {} }; }
        createGain() { return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: node => node }; }
        resume() { window.__audioResumes += 1; this.state = 'running'; return Promise.resolve(); }
      }
      Object.defineProperty(window, 'AudioContext', { configurable: true, value: FakeAudioContext });
    });
    await page.locator('#settingsBtn').click();
    await page.locator('#settingsSheet').waitFor({ state: 'visible' });
    await page.locator('#speechTestBtn').click();
    await page.waitForTimeout(100);
    let diagnostics = await page.locator('#speechDiagnostics').innerText();
    assert.match(diagnostics, /speech test tap/);
    assert.match(diagnostics, /speech speak\(\) returned/);
    assert.match(diagnostics, /speech voice selected.*Samantha\(en-US\)/);
    assert.match(diagnostics, /speech onstart/);
    assert.match(diagnostics, /speech onend/);
    assert.match(diagnostics, /mode=browser/);
    assert.match(diagnostics, /voices=1 \[Samantha\(en-US\)\]/);
    assert.match(diagnostics, /audioSession=playback\/inactive/);
    const calls = await page.evaluate(() => window.__speechCalls);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 3), ['phoenix', 'en-US', 0.92]);
    assert.equal(calls[0][3]?.name, 'Samantha');
    await page.locator('#toneTestBtn').click();
    await page.waitForTimeout(100);
    diagnostics = await page.locator('#speechDiagnostics').innerText();
    assert.match(diagnostics, /tone resume requested/);
    assert.match(diagnostics, /tone resume settled/);
    assert.match(diagnostics, /audioCtx=running/);
    assert.equal(await page.evaluate(() => window.__audioResumes), 1, 'tone test resumes an interrupted AudioContext');
    await page.waitForTimeout(1600);
    diagnostics = await page.locator('#speechDiagnostics').innerText();
    assert.match(diagnostics, /speech state after 1\.5s/);
    assert.equal(await page.evaluate(() => stats.attempts), 0, 'diagnostic speech does not record learning data');
  } finally { await context.close(); }
  console.log('PASS speech diagnostics: settings test records speech state/events and leaves learning data unchanged');
}

async function preservedLearningRules() {
  const { page, context } = await newPage();
  try {
    const result = await page.evaluate(() => {
      progress = {};
      bands = { current: 1, recent: [1, 1, 1, 1, 1, 0, 0, 0, 0], thousandRecent: [] };
      recordBandAnswer(true, 1);
      const sixStays = bands.current === 1;
      bands = { current: 1, recent: [1, 1, 1, 1, 1, 1, 0, 0, 0], thousandRecent: [] };
      markWord(vocab.find(item => item.r === 1).w, true);
      const sevenAdvances = bands.current === 2 && bands.recent.length === 0;
      const noUnseenProgress = Object.keys(progress).length === 1;
      const levelBounds = bandLo(2) === 101 && bandHi(2) === 200;

      bands = { current: 5, recent: [], thousandRecent: [...Array(69).fill(1), ...Array(30).fill(0)] };
      recordBandAnswer(true, 1); // Review in the current thousand, outside this hundred.
      const thousandAdvances = bands.current === 11 && bands.recent.length === 0 && bands.thousandRecent.length === 0;
      bands = { current: 1, recent: [1], thousandRecent: [1] };
      recordBandAnswer(true, 1001);
      const otherThousandIgnored = bands.current === 1 && bands.recent.length === 1 && bands.thousandRecent.length === 1;

      settings.length = 20;
      bands = { current: 3, recent: [], thousandRecent: [] };
      progress = Object.fromEntries(vocab.slice(0, 200).map(item => [item.w, { r: 0, w: 1, s: 0, next: 0 }]));
      const fullQueue = buildQueue();
      const fullCap = learningCount() === 20 && fullQueue.length === 20 && fullQueue.every(item => !!progress[item.w]);
      const fullNoSideEffects = Object.keys(progress).length === 200;
      progress = Object.fromEntries(vocab.slice(0, 19).map(item => [item.w, { r: 0, w: 1, s: 0, next: Date.now() + DAY }]));
      const oneSlotQueue = buildQueue();
      const noReservedSlots = oneSlotQueue.length === 20 && oneSlotQueue.filter(item => !progress[item.w]).length === 1 && learningCount() === 19;
      return { sixStays, sevenAdvances, noUnseenProgress, levelBounds, thousandAdvances, otherThousandIgnored, fullCap, fullNoSideEffects, noReservedSlots };
    });
    assert.deepEqual(result, Object.fromEntries(Object.keys(result).map(key => [key, true])));
  } finally { await context.close(); }
  console.log('PASS 100-word levels, 7/10 threshold, 70/100 thousand skip, untouched unseen progress, 20-word learning cap');
}

async function libraryCategoryPicker() {
  // Library category picker (user request, 26.10): choose all words, the
  // book, or one hundred-word band; the list scrolls through the category
  // and search composes with it.
  const { page, context } = await newPage();
  try {
    await page.locator('.tab-btn[data-tab="library"]').click();
    await page.waitForFunction(() => document.querySelectorAll('#libraryList .word-item').length > 0);
    const optionCount = await page.locator('#libCatSelect option').count();
    assert.equal(optionCount, 102, 'all + book + 100 bands');
    // Band 1: exactly the first hundred, in rank order, paged.
    await page.selectOption('#libCatSelect', '1');
    await page.waitForFunction(() => document.querySelector('#libraryCount').textContent.includes('רמה 1'));
    const bandOne = await page.evaluate(() => ({
      count: document.querySelector('#libraryCount').textContent,
      ranks: [...document.querySelectorAll('#libraryList .word-item .rank')].map(el => el.textContent)
    }));
    assert.ok(bandOne.count.startsWith('100 '), 'band 1 lists its hundred words');
    assert.equal(bandOne.ranks.length, 60, 'first page renders sixty rows');
    assert.equal(bandOne.ranks[0], '#1', 'band 1 starts at rank 1');
    assert.equal(bandOne.ranks[59], '#60', 'band 1 rows are its ranks in order');
    // The book category lists book words with their book serials.
    await page.selectOption('#libCatSelect', 'book');
    await page.waitForFunction(() => document.querySelector('#libraryCount').textContent.includes('הספר'));
    const bookFirst = await page.evaluate(() => document.querySelector('#libraryList .word-item .rank').textContent);
    assert.ok(bookFirst.includes('ספר #1'), 'book category starts at book serial 1');
    // Search composes with the chosen category.
    await page.selectOption('#libCatSelect', '1');
    await page.fill('#searchInput', 'the');
    await page.waitForFunction(() => document.querySelector('#libraryCount').textContent.includes('"the"'));
    const hits = await page.evaluate(() => [...document.querySelectorAll('#libraryList .word-item .w')].map(el => el.textContent));
    assert.ok(hits.length > 0 && hits.every(w => w.toLowerCase().includes('the')), 'search stays inside the chosen band');
    // Selected-category words are reachable by scrolling alone, no
    // "show more" tap: approaching the list bottom loads the next page
    // automatically until the whole category (book included) is rendered.
    await page.selectOption('#libCatSelect', 'book');
    await page.waitForFunction(() => document.querySelector('#libraryCount').textContent.includes('הספר'));
    const reached = await page.evaluate(async () => {
      const target = filteredVocab().length;
      for (let i = 0; i < 100 && document.querySelectorAll('#libraryList .word-item').length < target; i++) {
        window.scrollTo(0, document.body.scrollHeight);
        await new Promise(r => setTimeout(r, 150));
      }
      return {
        rendered: document.querySelectorAll('#libraryList .word-item').length,
        target,
        moreHidden: document.getElementById('moreBtn').classList.contains('hidden')
      };
    });
    assert.equal(reached.rendered, reached.target, 'scrolling alone renders every book word');
    assert.ok(reached.moreHidden, 'no show-more tap needed to finish the category');
    // Back to all words.
    await page.selectOption('#libCatSelect', 'all');
    await page.fill('#searchInput', '');
    await page.waitForFunction(() => !document.querySelector('#libraryCount').textContent.includes('רמה') && !document.querySelector('#libraryCount').textContent.includes('הספר'));
  } finally { await context.close(); }
  console.log('PASS library category picker: band/book categories scroll their words (auto-load, no show-more tap), search composes');
}

async function libraryStatusFilters() {
  // Library status filter (user request, 12.11): "not learned" means every
  // word outside the learned state; "unknown" is the explicit additive u mark
  // (fresh classifications and in-learning marks), never a quiz answer.
  const { page, context } = await newPage();
  try {
    await page.locator('.tab-btn[data-tab="library"]').click();
    const labels = await page.locator('#libStatusSelect option').allTextContents();
    assert.deepEqual(labels.map(label => label.trim()), ['כל מצבי הלמידה', 'עוד לא נלמדו', 'בלמידה', 'מסומנות כלא ידועות', 'נלמדו']);

    const membership = await page.evaluate(() => {
      progress = {
        the: { r: 1, w: 0, s: 1, next: Date.now() + 30 * DAY, last: 1000 },
        right: { r: 0, w: 1, s: 0, next: 0, last: 1001 },
        light: { r: 0, w: 0, s: 0, u: 1, last: 1002 },
        run: { r: 1, w: 1, s: 1, u: 1, next: 0, last: 1003 }
      };
      const has = (status, word) => {
        libStatus = status;
        return filteredVocab().some(item => item.w === word);
      };
      return {
        all: ['the', 'right', 'light', 'run', 'girl'].every(word => has('all', word)),
        notLearned: ['right', 'light', 'run', 'girl'].every(word => has('not-learned', word)) && !has('not-learned', 'the'),
        learning: ['right', 'run'].every(word => has('learning', word)) && !['the', 'light', 'girl'].some(word => has('learning', word)),
        unknown: ['light', 'run'].every(word => has('unknown', word)) && !['the', 'right', 'girl'].some(word => has('unknown', word)),
        learned: has('learned', 'the') && !['right', 'light', 'run', 'girl'].some(word => has('learned', word)),
        partialStar: libraryLevel(rec('run')) === '☆',
        learnedStar: libraryLevel(rec('the')) === '★'
      };
    });
    assert.deepEqual(membership, Object.fromEntries(Object.keys(membership).map(key => [key, true])),
      'each learning-status option matches the existing progress semantics');

    await page.selectOption('#libStatusSelect', 'not-learned');
    await page.waitForFunction(() => document.querySelector('#libraryCount').textContent.includes('עוד לא נלמדו'));
    await page.selectOption('#libStatusSelect', 'unknown');
    await page.fill('#searchInput', 'light');
    await page.waitForFunction(() => [...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === 'light'));
    const before = await page.evaluate(() => ({ stats: JSON.stringify(stats), bands: JSON.stringify(bands) }));
    await page.locator('#libraryList .known-toggle').first().click();
    await page.waitForFunction(() => progress.light && isLearned(progress.light));
    await page.waitForFunction(() => ![...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === 'light'));
    const after = await page.evaluate(() => ({
      record: progress.light,
      count: document.querySelector('#libraryCount').textContent,
      stats: JSON.stringify(stats),
      bands: JSON.stringify(bands)
    }));
    assert.deepEqual({ r: after.record.r, w: after.record.w, s: after.record.s, u: after.record.u }, { r: 1, w: 0, s: 1, u: undefined });
    assert.ok(after.count.startsWith('0 מילים'), 'unknown filter updates after the star clears the unknown mark');
    assert.equal(after.stats, before.stats, 'filter/star flow adds no quiz stats');
    assert.equal(after.bands, before.bands, 'filter/star flow adds no band answer');
  } finally { await context.close(); }
  console.log('PASS library status filter: not-learned/unknown semantics, accessible select, live row removal, no stats or band movement');
}

async function libraryStarMarksKnown() {
  // Library stars (user request, 12.11): tapping the pictured star applies the
  // same direct "known" rule as the book sheet, without a quiz answer, stats,
  // or band movement. A learned star is pressed and tapping it again is a no-op.
  const { page, context } = await newPage();
  const rowFor = async word => {
    await page.fill('#searchInput', word);
    await page.waitForFunction(word => [...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === word), word);
    const index = await page.evaluate(word => [...document.querySelectorAll('#libraryList .word-item .w')].findIndex(el => el.textContent === word), word);
    assert.ok(index >= 0, `library row for ${word}`);
    return page.locator('#libraryList .word-item').nth(index);
  };
  try {
    await page.locator('.tab-btn[data-tab="library"]').click();
    await page.selectOption('#libCatSelect', '4');
    await page.waitForFunction(() => document.querySelectorAll('#libraryList .word-item').length > 0);
    const before = await page.evaluate(() => ({ stats: JSON.stringify(stats), bands: JSON.stringify(bands) }));

    const girl = await rowFor('girl');
    assert.equal(await girl.locator('.known-toggle').getAttribute('aria-pressed'), 'false', 'fresh word star starts unpressed');
    await girl.locator('.known-toggle').click();
    await page.waitForFunction(() => progress.girl && isLearned(progress.girl));
    const clean = await page.evaluate(() => ({
      record: progress.girl,
      learned: isLearned(progress.girl),
      star: document.querySelector('#libraryList .known-toggle').textContent,
      pressed: document.querySelector('#libraryList .known-toggle').getAttribute('aria-pressed'),
      stats: JSON.stringify(stats),
      bands: JSON.stringify(bands)
    }));
    assert.equal(clean.learned, true, 'clean word is known after one star tap');
    assert.deepEqual({ r: clean.record.r, w: clean.record.w, s: clean.record.s, u: clean.record.u }, { r: 1, w: 0, s: 1, u: undefined });
    assert.ok(clean.record.next - clean.record.last >= 29 * 86400000, 'known word is scheduled at the longest interval');
    assert.equal(clean.star, '★', 'row star immediately shows learned');
    assert.equal(clean.pressed, 'true', 'row star is pressed after marking known');
    assert.equal(clean.stats, before.stats, 'star mark adds no quiz stats');
    assert.equal(clean.bands, before.bands, 'star mark adds no band answer');
    const firstRecord = JSON.stringify(clean.record);
    await girl.locator('.known-toggle').click();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => JSON.stringify(progress.girl)), firstRecord, 'tapping an already-known star is a no-op');

    await page.evaluate(() => {
      progress.known = { r: 1, w: 1, s: 1, next: 0, last: 1000 };
    });
    const known = await rowFor('known');
    assert.equal(await known.locator('.known-toggle').textContent(), '☆', 'one correct answer after a miss is progress, not a filled learned star');
    assert.equal(await known.locator('.known-toggle').getAttribute('aria-pressed'), 'false', 'partial recovery remains unpressed');
    await known.locator('.known-toggle').click();
    await page.waitForFunction(() => progress.known?.s === 2);
    const afterMiss = await page.evaluate(() => ({
      record: progress.known,
      learned: isLearned(progress.known),
      stats: JSON.stringify(stats),
      bands: JSON.stringify(bands)
    }));
    assert.equal(afterMiss.learned, true, 'word with an earlier miss follows the two-streak learned rule');
    assert.deepEqual({ r: afterMiss.record.r, w: afterMiss.record.w, s: afterMiss.record.s, u: afterMiss.record.u }, { r: 2, w: 1, s: 2, u: undefined });
    assert.equal(afterMiss.stats, before.stats, 'miss-history star mark still adds no quiz stats');
    assert.equal(afterMiss.bands, before.bands, 'miss-history star mark still adds no band answer');
  } finally { await context.close(); }
  console.log('PASS library star: tap marks clean and previously-missed words known, partial recovery stays unfilled, pressed/no-op state, no stats or band movement');
}

async function libraryUnknownMarks() {
  // Library X (user request, 12.11): marking unknown is the same additive
  // classification as reader/sort mode, never a quiz answer or band answer.
  // Fresh, in-learning, and learned records each keep their existing history.
  const { page, context } = await newPage();
  const rowFor = async word => {
    await page.fill('#searchInput', word);
    await page.waitForFunction(word => [...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === word), word);
    const index = await page.evaluate(word => [...document.querySelectorAll('#libraryList .word-item .w')].findIndex(el => el.textContent === word), word);
    assert.ok(index >= 0, `library row for ${word}`);
    return page.locator('#libraryList .word-item').nth(index);
  };
  try {
    await page.locator('.tab-btn[data-tab="library"]').click();
    await page.selectOption('#libCatSelect', '4');
    await page.waitForFunction(() => document.querySelectorAll('#libraryList .word-item').length > 0);
    const before = await page.evaluate(() => ({ stats: JSON.stringify(stats), bands: JSON.stringify(bands) }));

    const fresh = await rowFor('girl');
    assert.equal(await fresh.locator('.unknown-toggle').getAttribute('aria-pressed'), 'false', 'fresh word starts without an unknown mark');
    await fresh.locator('.unknown-toggle').click();
    await page.waitForFunction(() => progress.girl?.u === 1);
    const classified = await page.evaluate(() => ({
      record: progress.girl,
      star: document.querySelector('#libraryList .known-toggle').textContent,
      pressed: document.querySelector('#libraryList .unknown-toggle').getAttribute('aria-pressed'),
      stats: JSON.stringify(stats),
      bands: JSON.stringify(bands)
    }));
    assert.deepEqual({ r: classified.record.r, w: classified.record.w, s: classified.record.s, u: classified.record.u }, { r: 0, w: 0, s: 0, u: 1 });
    assert.equal(classified.star, '⏳', 'fresh classified word keeps the unknown hourglass display');
    assert.equal(classified.pressed, 'true', 'X is pressed after marking unknown');
    assert.equal(classified.stats, before.stats, 'fresh unknown mark adds no quiz stats');
    assert.equal(classified.bands, before.bands, 'fresh unknown mark adds no band answer');
    await fresh.locator('.unknown-toggle').click();
    await page.waitForFunction(() => !progress.girl);
    assert.equal(await fresh.locator('.known-toggle').textContent(), '☆', 'removing a fresh classification returns the outline star');
    assert.equal(await fresh.locator('.unknown-toggle').getAttribute('aria-pressed'), 'false', 'X clears with the classification');

    await page.evaluate(() => {
      progress.known = { r: 1, w: 1, s: 1, next: 1234, last: 1000 };
    });
    const learning = await rowFor('known');
    await learning.locator('.unknown-toggle').click();
    await page.waitForFunction(() => progress.known?.u === 1);
    const learningMarked = await page.evaluate(() => ({ record: progress.known, star: document.querySelector('#libraryList .known-toggle').textContent, pressed: document.querySelector('#libraryList .unknown-toggle').getAttribute('aria-pressed') }));
    assert.deepEqual({ r: learningMarked.record.r, w: learningMarked.record.w, s: learningMarked.record.s, u: learningMarked.record.u }, { r: 1, w: 1, s: 1, u: 1 });
    assert.ok(learningMarked.record.next > 1234, 'in-learning unknown mark nudges the word due now');
    assert.equal(learningMarked.star, '☆', 'in-learning unknown mark keeps the not-learned star display');
    assert.equal(learningMarked.pressed, 'true', 'X is pressed for the additive unknown mark');
    await learning.locator('.unknown-toggle').click();
    await page.waitForFunction(() => progress.known && !progress.known.u);
    assert.deepEqual(await page.evaluate(() => ({ r: progress.known.r, w: progress.known.w, s: progress.known.s, u: progress.known.u })),
      { r: 1, w: 1, s: 1, u: undefined }, 'unmarking removes only the u flag');

    await page.evaluate(() => {
      progress.girl = { r: 1, w: 0, s: 1, next: 1234, last: 1000 };
    });
    const learned = await rowFor('girl');
    assert.equal(await learned.locator('.known-toggle').textContent(), '★', 'learned word starts with a filled star');
    await learned.locator('.unknown-toggle').click();
    await page.waitForFunction(() => progress.girl?.u === 1);
    const learnedMarked = await page.evaluate(() => ({ record: progress.girl, star: document.querySelector('#libraryList .known-toggle').textContent, pressed: document.querySelector('#libraryList .unknown-toggle').getAttribute('aria-pressed') }));
    assert.deepEqual({ r: learnedMarked.record.r, w: learnedMarked.record.w, s: learnedMarked.record.s, u: learnedMarked.record.u }, { r: 1, w: 0, s: 1, u: 1 });
    assert.equal(learnedMarked.star, '☆', 'unknown mark suppresses the learned star without changing history');
    assert.equal(learnedMarked.pressed, 'true', 'X is pressed after unmarking a learned word as unknown');
    await learned.locator('.unknown-toggle').click();
    await page.waitForFunction(() => progress.girl && !progress.girl.u);
    assert.deepEqual(await page.evaluate(() => ({ r: progress.girl.r, w: progress.girl.w, s: progress.girl.s, u: progress.girl.u })),
      { r: 1, w: 0, s: 1, u: undefined }, 'removing the mark restores the same learned record');

    await page.selectOption('#libStatusSelect', 'unknown');
    await page.evaluate(() => { progress.known.u = 1; });
    await page.fill('#searchInput', 'known');
    await page.evaluate(() => renderLibrary());
    await page.waitForFunction(() => [...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === 'known'));
    await page.locator('#libraryList .unknown-toggle').first().click();
    await page.waitForFunction(() => ![...document.querySelectorAll('#libraryList .word-item .w')].some(el => el.textContent === 'known'));
    const finalState = await page.evaluate(() => ({ stats: JSON.stringify(stats), bands: JSON.stringify(bands) }));
    assert.equal(finalState.stats, before.stats, 'all library unknown toggles add no quiz stats');
    assert.equal(finalState.bands, before.bands, 'all library unknown toggles add no band answer');
  } finally { await context.close(); }
  console.log('PASS library X: fresh, in-learning, and learned unknown marks preserve history, filters, stats, and bands');
}

async function homeModeChoices() {
  const { page, context } = await newPage();
  try {
    const before = await page.evaluate(() => ({p:JSON.stringify(progress),s:JSON.stringify(stats),b:JSON.stringify(bands)}));
    for (const mode of ['cards','sort','choice','reverse','typing']) {
      await page.locator(`[data-home-mode="${mode}"]`).click();
      assert.equal(await page.locator(`[data-home-mode="${mode}"]`).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.evaluate(() => settings.mode), mode);
      assert.equal(await page.locator('#modeSelect').inputValue(), mode);
      await page.locator('#startBtn').click();
      await page.waitForFunction(() => session.active);
      if (['cards','sort'].includes(mode)) assert.ok(await page.locator('#flashcardBox').isVisible());
      if (['choice','reverse'].includes(mode)) assert.equal(await page.locator('#answers button').count(), 4);
      if (mode === 'typing') assert.ok(await page.locator('#typingInput').isVisible());
      await page.evaluate(() => finishSession(true));
      await page.locator('#homeBtn').click();
    }
    assert.deepEqual(await page.evaluate(() => ({p:JSON.stringify(progress),s:JSON.stringify(stats),b:JSON.stringify(bands)})), before, 'choosing/viewing modes does not change learning data');
    await page.locator('[data-home-mode="sort"]').click();
    await page.selectOption('#homeSortScope','book');
    assert.equal(await page.locator('#sortScopeSelect').inputValue(),'book');
    await page.locator('[data-home-mode="choice"]').click();
    fs.mkdirSync(path.join(root,'test-results/home-modes'),{recursive:true});
    for (const width of [390,320]) {
      await page.setViewportSize({width,height:844});
      await page.evaluate(() => window.scrollTo(0,0));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({path:path.join(root,`test-results/home-modes/phone-${width}.png`)});
    }
    await page.locator('#sortListBtn').click();
    await page.locator('#sortListPanel').waitFor({state:'visible'});
    console.log('PASS home mode picker: existing five modes, four-answer game, sort scope, list entry and unchanged learning data');
  } finally { await context.close(); }
}


(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/vocab-app/`;
  browser = await chromium.launch({
    args: ['--no-sandbox'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {})
  });
  await homeModeChoices();
  await stalledDetailsDoNotBlockPractice();
  await unambiguousChoicesAndContext();
  await feedbackAndContinuation();
  await simpleWordCardAndLongWords();
  await flashcardWordStaysOneLine();
  await speakerPlaysWord();
  await iphoneWordPlayback();
  await speechDiagnosticsPanel();
  await preservedLearningRules();
  await libraryCategoryPicker();
  await libraryStatusFilters();
  await libraryStarMarksKnown();
  await libraryUnknownMarks();
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
});
