import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";

process.env.PORT = "0";
const { server } = await import("./server.mjs");
if (!server.listening) await once(server, "listening");
const endpoint = `http://127.0.0.1:${server.address().port}/api/triage`;
after(() => new Promise((resolve) => server.close(resolve)));

const manualReview = { status: "manual_review", topic: null, draft: null };

async function post(body) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: response.status, body: await response.json() };
}

test("API возвращает тему и черновик для обычной заявки", async () => {
  assert.deepEqual(await post(JSON.stringify({ text: "Где моя доставка?" })), {
    status: 200,
    body: {
      status: "ready",
      topic: "delivery",
      draft: "Спасибо за обращение. Уточним детали заявки.",
    },
  });
});

test("API отклоняет пустой, отсутствующий, нестроковый и битый ввод", async () => {
  for (const body of ['{"text":""}', '{"text":"   "}', "{}", '{"text":42}', "null", '{"text":']) {
    assert.deepEqual(await post(body), {
      status: 400,
      body: { status: "invalid_input" },
    }, body);
  }
});

test("API переводит заявку на ручной разбор при каждом сбое имитатора", async (t) => {
  for (const tag of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
    await t.test(tag, async () => {
      const start = performance.now();
      const response = await post(JSON.stringify({ text: tag }));
      if (tag === "[timeout]") {
        assert.ok(performance.now() - start < 1_000, "API должно ответить до завершения имитатора");
      }
      assert.deepEqual(response, { status: 200, body: manualReview });
    });
  }
});

const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];

function mountPage() {
  const message = { value: "" };
  const result = { textContent: "" };
  const requests = [];
  let submit;
  const form = {
    addEventListener(event, handler) {
      assert.equal(event, "submit");
      submit = handler;
    },
  };
  const elements = { form, "#message": message, "#result": result };
  runInNewContext(script, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: () => new Promise((resolve, reject) => requests.push({
      respond: (body) => resolve({ ok: true, status: 200, json: async () => body }),
      reject,
    })),
  });
  return {
    result,
    requests,
    submit(text) {
      message.value = text;
      return submit({ preventDefault() {} });
    },
  };
}

test("страница очищает предыдущий черновик при ручном разборе и пустом вводе", async () => {
  const page = mountPage();
  const first = page.submit("Доставка");
  page.requests[0].respond({ status: "ready", topic: "delivery", draft: "Первый черновик" });
  await first;
  assert.match(page.result.textContent, /Доставка[\s\S]*Первый черновик/);

  const second = page.submit("[bad-topic]");
  assert.doesNotMatch(page.result.textContent, /Первый черновик/);
  page.requests[1].respond(manualReview);
  await second;
  assert.equal(page.result.textContent, "Автоматический разбор недоступен. Разберите заявку вручную.");

  await page.submit("  ");
  assert.equal(page.requests.length, 2);
  assert.equal(page.result.textContent, "Введите текст заявки.");
});

test("поздние успех и ошибка не заменяют результат свежего запроса", async () => {
  const page = mountPage();
  const oldSuccess = page.submit("Доставка");
  const oldFailure = page.submit("Другой вопрос");
  const latest = page.submit("Цена");

  page.requests[2].respond({ status: "ready", topic: "pricing", draft: "Свежий черновик" });
  await latest;
  const current = page.result.textContent;
  assert.match(current, /Стоимость[\s\S]*Свежий черновик/);

  page.requests[0].respond({ status: "ready", topic: "delivery", draft: "Устаревший черновик" });
  await oldSuccess;
  assert.equal(page.result.textContent, current);

  page.requests[1].reject(new Error("Network error"));
  await oldFailure;
  assert.equal(page.result.textContent, current);
});
