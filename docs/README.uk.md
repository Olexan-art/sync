# @hromada/sync

**Peer-to-peer синхронізація папок як бібліотека для Node.js: без сервера, без хмари, без акаунта - і без жодної
втраченої прийнятої версії.**

[![npm](https://img.shields.io/npm/v/%40hromada%2Fsync)](https://www.npmjs.com/package/@hromada/sync)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/Olexan-art/sync/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.15-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)
[![deps](https://img.shields.io/badge/dependencies-1%20(recpack)-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)

[English](https://github.com/Olexan-art/sync/blob/main/README.md) · Українська · [Документація і приклади](https://hromada.pages.dev/sync/)

<img alt="Два ноутбуки офлайн змінюють той самий файл; коли зустрічаються, на обох той самий переможець і копія іншої версії" src="https://raw.githubusercontent.com/Olexan-art/sync/main/docs/demo.gif">

Третя бібліотека родини: [hromada](https://github.com/Olexan-art/hromada) з'єднує машини,
[recpack](https://github.com/Olexan-art/recpack) компактно пакує дані, **sync** тримає папки однаковими. Вона задумана
**бібліотекою**: кілька рядків, і синхронізована папка є у вашому
Node-сервісі, а `explain()` (етап 0.7) пояснюватиме кожне рішення.

## Початок

Дві машини в одній програмі, щоб спробувати: ноутбук ділиться текою, NAS тримає копію. На справжніх машинах кожна
виконує свою половину, а запрошення передається з однієї на іншу як текст.

```sh
npm install @hromada/sync hromada
```

```js
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createMesh, joinMesh } from "hromada/mesh";
import { accept, onOffer, syncFolder } from "@hromada/sync";

const home = mkdtempSync("sync-demo-"); // на справжніх машинах: ваші шляхи
for (const d of ["laptop", "nas"]) mkdirSync(`${home}/${d}`);

// мережа: ноутбук її створює, NAS приєднується за запрошенням
const laptop = await createMesh({ dir: `${home}/laptop-mesh`, name: "laptop" });
const nas = await joinMesh(laptop.createInvite(), { dir: `${home}/nas-mesh`, name: "nas" });

// на NAS: прийняти запрошення від ноутбука
let copy;
onOffer(nas, async (offer) => {
  if (offer.fromName === "laptop") copy = await accept(nas, offer, { path: `${home}/nas` });
});

// на ноутбуці: поділитися текою - "receive" це копія лише для читання; "both" синхронізує в обидва боки
writeFileSync(`${home}/laptop/notes.md`, "hello");
const docs = await syncFolder(laptop, { path: `${home}/laptop`, with: { nas: "receive" }, watch: true });

while (!existsSync(`${home}/nas/notes.md`)) await new Promise((r) => setTimeout(r, 100));
console.log("на NAS є notes.md");
await docs.close();
await copy.close();
await laptop.stop();
await nas.stop();
```

## Стан

Версія 0.7: справжні теки синхронізуються між учасниками мережі hromada, з режимами `both`, `send` і `receive`,
запрошеннями, гостями з `until`, відстеженням змін (watcher) і теками на 100 000 файлів. CLI, `status` і `explain` - далі
([PLAN.md](https://github.com/Olexan-art/sync/blob/main/PLAN.md)); до 1.0 API може змінюватись.

## Нове в 0.7

- **Великі файли через далеке з'єднання йдуть у багато разів швидше**: 20 МБ при затримці 100 мс туди й назад за 1,9 с
  (було 33 с).
- **Дрібна правка не чекає на великий файл**, який ще в дорозі (0,5 с, у тому самому вимірі було 31,6 с).
- **Після обриву великий файл докачується** з того, що вже прийшло, з перевіркою кожної частини, і після перезапуску теж.
- **Кошик чиститься через 30 днів** (`trashKeepMs`).
- **Жоден рядок `.hromada-ignore` не може зупинити програму**, а ключ копії може прочитати лише його користувач.

Працює з копіями 0.6.x в обидва боки. Усе в [CHANGELOG.md](https://github.com/Olexan-art/sync/blob/main/CHANGELOG.md).

## Що гарантує рушій

- **Порядок не важить.** Стан папки - чиста функція від набору записів: копії з однаковими записами бачать однакову
  папку, хоч би в якому порядку записи прийшли.
- **Жодна прийнята версія не губиться** (замінений чи видалений файл лежить у кошику 30 днів). Дві одночасні правки зберігаються обидві: переможець на місці, інша - як
  `назва.sync-conflict-<час>-<id>.ext`, з однаковою назвою на кожній машині. Правка перемагає видалення, тека - файл.
- **Підписано й перевірено.** Кожен запис підписує автор (ed25519) пачками, корінь дерева Меркла (RFC 9162) яких
  підписаний разом з id мережі й папки; посередник може затримати записи, але не підробити.
- **Доступ - один на всю папку.** Хто може писати, вирішується скрізь однаково; відкликання пристрою зберігає все, що
  чесна машина вже прийняла, і відкидає все пізніше.
- **Стійкість до відновлень і клонів.** Кожен запуск копії - нова епоха, пов'язана з попередньою; машина з бекапу або
  клон віртуалки з тією самою ідентичністю не може сховати нічию версію.

## Як перевірено

- 199 тестів: еталонні вектори (корені Меркла Certificate Transparency, вектор ed25519 з RFC 8032), канонічне
  кодування, кожне правило записів, конфлікти, доступ, епохи, знімки, приклади.
- **Fuzz у симуляції**: світи з 3-5 копій, випадкові правки, видалення, часткова доставка не за порядком, рестарти,
  відновлення зі старих бекапів, клони віртуалок, відкликання; після «загоєння мережі» кожен світ мусить зійтися без
  жодної втраченої прийнятої версії. **5 000 світів по 120-200 кроків - чисто**; дорогою fuzz знайшов 15 справжніх
  способів загубити дані, кожен виправлено і записано в [SPEC.md](https://github.com/Olexan-art/sync/blob/main/SPEC.md).
- **Справжня мережа** (0.4): дві копії з правками, учасник без доступу, пізній учасник, підроблене і повторене
  привітання, відкликана копія - кожен тест безпеки перевірено: без свого захисту він падає.
- **Великі файли** (0.7): випадкові світи з правками з обох боків, обривами, перезапусками й пошкодженими частинами
  сходяться, і нічого записаного не губиться (440 світів чисто); перевірено з опублікованою 0.6.6 в обидва боки.
- **Великі теки** (0.6): `bench/scale.ts` і `bench/heap.ts` їх вимірюють; оновлення стану на місці в кожному
  fuzz-світі звіряється з повним перерахунком (`SYNC_CHECK_STATE`).

| 100 000 файлів (1-4 КБ, Windows, NTFS) | |
|---|---|
| перше сканування й запис | 183 с (з них диск - 170 с) |
| повне повторне сканування без змін | 6-10 с (`lstat` кожного файла) |
| одна правка, повідомлена шляхом (watcher) | 0,9 с |
| прийняти один запис і застосувати | 0,65 с + 0,9 с |
| записати всі 100 000 файлів на другій машині | 275 с |
| пам'ять | ~4,2 КБ на файл (~420 МБ на 100 000) |

```sh
npm ci && npm run build && npm test             # 199 тестів: юніт, диск зі збоями, мережа, 120 світів рушія, 6 світів на дисках
FUZZ_RUNS=2000 FUZZ_STEPS=200 npm test          # більше
```

## Приклади

[examples/](https://github.com/Olexan-art/sync/tree/main/examples): десять цілих програм приблизно по 30 рядків, тести запускають їх при кожній зміні.

| Файл | Що показує |
|---|---|
| [01-conflict-two-laptops.mjs](https://github.com/Olexan-art/sync/blob/main/examples/01-conflict-two-laptops.mjs) | Дві офлайн-правки одного файлу: однаковий переможець і одна копія на обох |
| [02-order-does-not-matter.mjs](https://github.com/Olexan-art/sync/blob/main/examples/02-order-does-not-matter.mjs) | Зміни трьох машин у всіх 6 порядках надходження: один результат |
| [03-revoke-a-laptop.mjs](https://github.com/Olexan-art/sync/blob/main/examples/03-revoke-a-laptop.mjs) | Загублений ноутбук відкликано: написане раніше лишається, вкрадений ключ писати не може |
| [04-restore-from-backup.mjs](https://github.com/Olexan-art/sync/blob/main/examples/04-restore-from-backup.mjs) | Машина з давнього бекапу пише офлайн: жодна версія не перезаписана |
| [05-two-real-folders.mjs](https://github.com/Olexan-art/sync/blob/main/examples/05-two-real-folders.mjs) | Дві справжні теки: файли й теки доходять, правка з обох боків - обидві версії, видалене йде в кошик |
| [06-over-the-mesh.mjs](https://github.com/Olexan-art/sync/blob/main/examples/06-over-the-mesh.mjs) | Два учасники мережі hromada: файл і його правка йдуть шифрованими з'єднаннями |
| [07-jsonld-site-sync.mjs](https://github.com/Olexan-art/sync/blob/main/examples/07-jsonld-site-sync.mjs) | Усі три бібліотеки: JSON-LD сайту за його sitemap (WordPress, Shopify, будь-який), стиснений recpack, на другій машині; на другий день їде лише мала дельта, і видно сторінку, що загубила ціну |
| [08-nas-receive.mjs](https://github.com/Olexan-art/sync/blob/main/examples/08-nas-receive.mjs) | NAS, запрошений ноутбуком: бере всі зміни в режимі `receive` лише з правом читання, свої файли тримає в себе, а видалене потрапляє в його кошик |
| [09-publish-send.mjs](https://github.com/Olexan-art/sync/blob/main/examples/09-publish-send.mjs) | Сайт публікується на два сервери: публікатор у режимі `send`, сервери в `receive`; ручна правка на сервері відходить убік як локальна копія, коли приходить нова версія |
| [10-guest-until.mjs](https://github.com/Olexan-art/sync/blob/main/examples/10-guest-until.mjs) | Гість, запрошений з `until`: читає до цього часу, потім не отримує нічого нового і зберігає те, що вже скопіював |

Сам рушій, без диска й мережі - дві машини й записи, якими вони обмінюються:

```js
import { createHash, randomBytes } from "node:crypto";
import { hex, Replica, replicaKey, RIGHTS } from "@hromada/sync";

const homeKey = replicaKey(), workKey = replicaKey();
const folder = { meshId: randomBytes(32), folderId: randomBytes(16), owner: hex(homeKey.replicaId) };
const home = new Replica({ ...folder, key: homeKey });
const work = new Replica({ ...folder, key: workKey });
home.grant(work.principal, RIGHTS.read | RIGHTS.write);

const bytes = Buffer.from("hello"), sha = createHash("sha256").update(bytes).digest();
home.write("notes.md", { type: "file", size: bytes.length, mtime: Date.now(), sha256: sha, chunks: [{ len: bytes.length, sha }] });
home.flush();                                   // підписані пачки, готові до відправлення
work.receiveRecords(home.records());            // перевірено й об'єднано, у будь-якому порядку
console.log([...work.view().keys()]);           // [ "notes.md" ], однаково на кожній машині
```

## Документи

- [PLAN.md](https://github.com/Olexan-art/sync/blob/main/PLAN.md) - що робитиме v1: три режими папок (`both`, `send`, `receive`), `.hromada-trash`, watcher, CLI,
  MCP, `explain()`; гарантії й етапи.
- [SPEC.md](https://github.com/Olexan-art/sync/blob/main/SPEC.md) - формат 1. [SECURITY.md](https://github.com/Olexan-art/sync/blob/main/SECURITY.md) - модель загроз. [CHANGELOG.md](https://github.com/Olexan-art/sync/blob/main/CHANGELOG.md).

Node.js 22.15+, одна залежність (recpack). Apache-2.0.
