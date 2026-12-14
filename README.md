# dsh-fallback-continue

當對話因紅字「本輪運行失敗」(turn error) 而終止時，這個外掛會自動替**那個會話**送出「繼續」，在無人值守下努力完成目標。

## 行為模型（無人值守，努力完成目標）

- 一個 turn 以 `error`（紅字「本輪運行失敗」）或以 `max-tokens`（橘字「已达到输出 token 上限／回答被截断」，回答被截斷）結束時，開始／延續一段「失敗連續」。
- 排一個倒數；倒數歸零時送出設定文字（預設「繼續」）**一次，然後停止計時**——改為等待大模型的下一輪結果。
- **排隊提示詞保留，等「繼續」成功才放行**（1.14.0／1.15.0）：失敗發生時**已經排在 inbox 裡**的提示詞、以及**之後才被 DSH 排進 next-turn 的普通使用者輸入**（含你在失敗 turn 期間按 Enter、RPC 較晚才落地的情況）都會先被**保留**（從 agent 的 inbox 暫時移出），不會在「繼續」之前搶先開跑。「繼續」插隊送出（steering 進 next-step）之後，這些提示詞**仍然維持保留**——送出成功只代表 driver 收下了輸入，不代表中斷的任務已經接續。要等「繼續」**真的成功**（模型有輸出，或該輪以 `completed` 結束且帶有內容），才會按原本順序（FIFO）放回 next-turn 排隊，接著依序執行。1.14.0 修正了「送出就立刻歸位」；1.15.0 再補上先前漏掉的一條：使用者的 followup 只要在失敗**之後**才落地，就被誤判成接管而提前執行——現在它和已排隊的工作一樣要等「繼續」。保留時先掃 next-step 再掃 next-turn，使歸位順序與 driver 的領取優先序一致。取消、明確插隊接管、關閉外掛等其他停止方式也會把保留的提示詞放回，不會遺失；唯有 archive 會連同排隊訊息一起取消。
- **倒數期間看得到、也改得動排隊提示詞**（1.13.0）：被保留的提示詞雖然暫時離開 agent 的 inbox，仍會**原樣顯示在輸入框上方的排隊面板**（`conversation.composer.dock`），右下角浮動條也會出現 `📝 N 排隊` 的可點擊標記（點開是同一份清單）。面板會標明「倒數結束後先送出『繼續』，成功後才依序執行」，每一則提示詞都能**就地編輯文字並儲存**（附件保留、不可清成空白，除非仍有附件）。編輯只是排隊維護，**不會停止倒數、不算使用者接管**；「繼續」成功後送出的仍是佇列中編輯後的最新文字。面板在「已送出『繼續』、等待結果」期間也持續顯示，因為這段時間提示詞仍在保留中。
- **接管方式（1.15.0）**：循環進行中（倒數或已送出「繼續」）只有**明確的插隊**才是接管——`steer` 模式（DSH 的「插入／steer」輸入，會進 next-step）會立即停止循環、放行所有保留中的提示詞，插隊訊息馬上被執行；一般按 Enter（DSH 預設的 `busyEnter: 'queue'`，進 next-turn）則和排隊工作一樣被保留，等「繼續」成功後才執行。**已暫停**循環時的新輸入仍視為接管（暫停＝你要手動駕駛）。要立刻執行保留中的提示詞，請按浮動條的 ✕／設定頁的「取消」——那會停止循環並把整條佇列放回 inbox。
- 若下一輪**又**失敗，連續失敗數 +1，按列表**遞增**重試間隔（`5 → 10 → 15 → 30 → 60 → 60 → 60 → 60`，之後固定 60 分鐘），重新排一個倒數；倒數期間排隊任務會**再次被保留**，直到下一次「繼續」成功才放行（每個重試循環都如此）。
- 中間若有成功（turn 以 `completed` 結束），**整段失敗連續重置回最開始**（下次失敗從 5 分鐘重新起算）。

所以它不是「無腦無限重試」，而是：失敗→送一次→等下一輪；連續失敗才逐步拉長間隔；一旦成功就歸零。

## 觸發與停止

- **觸發**：簡中／繁中／英文介面的紅字都一樣，因為判斷依據是 Host 的 `turn/end` 事件與 `agent/error` 事件（以 turn 編號去重），而非前端字串。
- **停止**：你明確插隊（`steer`）或暫停後送出訊息、重試成功（重置）、turn 被中止（`aborted`，例如你按下停止鍵）、按取消／✕、會話被 **archive**、超過上限時數（預設 24h，`0`＝無上限）、或外掛被關閉。
- **archive 會立刻取消倒數**（1.11.4）：把會話封存代表你不要這個會話了，所以倒數**當場歸零**——不等它走完。正在倒數、已暫停的倒數、以及已送出「繼續」正在等結果的狀態都一樣立刻停止，保留中的排隊訊息也一併取消（封存的會話不會再開，不會有人去讀那些訊息）。DSH 封存時只會發 `domain/changed`（沒有 `session/archived`），而且本外掛**沒有** `inject` `workspaceRegistry`，所以服務可能比外掛晚掛載——早期版本在建立時讀一次服務，讀到 `undefined` 就**整個行程永久失去 archive 偵測**，倒數會照跑完。現在改成每次檢查才讀，封存一定會被看到。
- **受阻重排（`blocked`）**：若「繼續」在 pre-step 階段被其他外掛拒絕（例如子代理數量上限、RPM 限制的 reject 模式），該次輸入會被丟棄、turn 以 `blocked` 結束——此時**視同失敗重新倒數**（照遞增間隔再送一次），不會讓循環卡死在等待中。
- **上限停止記錄**：超過上限停止時，會在該會話的對話記錄中寫入一則通知訊息（⛔ 自動繼續已停止…），讓使用者能看到無人值守循環為何完全停止。
- **429 限流冷卻**：若最後一次失敗是 API 429（Rate Limit，`code === RATE_LIMIT` 或 HTTP 429），**不停止**，改為固定間隔（`cooldownMinutes`，預設 720 分鐘，可在 UI 設定）送出「繼續」以冷卻；連續 429 維持此間隔，回復正常後自動切回原遞增間隔。進入冷卻時在會話寫入通知（含本次 429 **發生時間**與**預計下次送出時間**）。冷卻期間排隊提示詞同樣被保留。
- **422 內容安全拒絕直接停止**（1.12.2）：若失敗是模型端以 **422** 拒絕輸入（例如 `input rejected by content safety screening`），重送「繼續」只會被同一道安全檢查再擋一次，因此**不排倒數、不送出「繼續」**，直接讓該會話維持失敗；同時在會話寫入一則停止通知，說明需修改任務或提示內容後手動接手。一般與內容安全無關的 422 仍照常重試。
- **送出即置頂「最新更新」**（1.12.3）：每次送出「繼續」時，該訊息以使用者身分記錄（`source: { kind: 'user' }`，代表你送出的輸入），因此 DSH 會推進該會話的 `sessionListMetadata.lastPromptAt` 並發出 `api-session/activity`——在「Order by → Last updated（最新更新）」排序下，該會話會**立刻跳到最上方**，重新開啟 DSH 後順序仍然保留。外掛會先把自己的訊息標記為「自己的」，所以這次送出不會被誤判為你手動接管而停止循環；倒數期間的排隊保留也不會把它重複收回。
- **空轉防護**：保留提示詞期間，driver 偶爾會關閉一個沒有內容的 completed 邊界 turn（排程收斂的副產物）。這種 turn 不算成功——不會重置連續失敗、也不會提前放行保留中的提示詞；只有真正有輸入／輸出的完成才會放行。
- **持久化**：設定是**一般的 DSH volatile Config**（見下方「設定如何儲存」），重啟 `dsh web` 後仍保留。
- **保留提示詞的持久性限制**：保留中的提示詞（包括你在此期間按 Enter 排進 next-turn 的訊息）放在外掛的記憶體佇列裡，保留時間從「失敗倒數中」一路到「『繼續』成功（或循環停止）」為止；送出「繼續」後仍持續保留，等它成功才歸位。正常停止（成功、取消、接管、關閉外掛、`dsh web` 正常重啟）都會即時放回 inbox，不會遺失；僅**程序異常終止**（crash／強制 kill）且恰好在保留期間，該輪保留佇列才無法回放。
- **多語 UI**：繁中／簡中／英文（透過 `locale` service）。
- **Session format v4 訊息**：外掛送出的「繼續」是使用者身分的 v4 訊息（`source: { kind: 'user' }`，見上方「送出即置頂」），通知訊息則帶 producer-owned source（`source: { kind: 'plugin:dsh-plugin-fallback-continue' }`，另帶 `form: 'notice'` 與 ≤120 字的 `summary`）。DSH 0.2 的 v4 codec 會**拒絕**舊的 v3 包裝 `{ kind: 'plugin', plugin }`（讀寫皆然），一則這樣的訊息會讓整個 session log 無法持久化；`test/controller.test.mjs` 釘住這兩個形狀。

## 可設定項目

| 項目 | 說明 | 預設 |
| --- | --- | --- |
| 啟用 | 總開關 | 關 |
| 自動送出的文字 | 每次送給大模型的文字 | 繼續 |
| 重試間隔（分鐘） | 逗號分隔，用完重複最後一個 | `5,10,15,30,60,60,60,60` |
| 超過上限自動停止 | 啟用 24h 這類上限 | 開 |
| 上限時數 | 從最近一次失敗連續起算，`0`＝無上限 | 24 |
| 429 冷卻間隔（分鐘） | 遇到 429 後改用的固定重試間隔 | 720 |

## UI

- **右下角浮動條**（只看當前會話）：倒數中顯示 `⏳ 4:59 後自動繼續「繼續」(#2)`，每秒更新；點文字＝暫停／繼續，點 ✕＝取消。送出後顯示 `已送出「繼續」，等待結果`（不再計時）。若此刻有排隊提示詞被保留，條上會多一個 `📝 N 排隊`，點一下展開清單（可編輯）。
- **輸入框上方的排隊面板**：倒數中若有被保留的提示詞，輸入框上方會顯示「⏳ 排隊提示詞（N）」面板，列出每一則提示詞與剩餘時間，並提供「編輯／儲存／取消」。這就是原本 pending 提示詞會出現的位置，因此不必切到設定頁也能知道「其實還有工作在排隊」。
- **設定頁「失敗自動繼續」**：總開關、自動文字、間隔、上限設定，以及完整等待清單（每條的倒數／狀態、第幾次、失敗原因、保留中的排隊訊息數、暫停／立即重試／取消）。倒數中按鈕顯示「暫停」，點擊後狀態列顯示「已暫停」、按鈕變為「繼續」。卡片底部顯示版本號。
- **工作區會話清單**（不必切換進會話）：進入等待的會話，其列尾會顯示小徽章——倒數中橘色 `⏳`、已送出「繼續」等待結果綠色 `✓`、已暫停灰色 `⏸`，懸停可看「正等待自動送出『繼續』· 剩餘時間 (第幾次)」。徽章掛在 DSH 原生的列尾座位（`sidebar.session.row.trailing`），**每個列出的會話都會渲染**，包含你沒有點開的那一個；因此「綠色已完成」與「綠色但正在倒數」不會再難以分辨。倒數或暫停期間，列首的原生狀態綠點會**暫時隱藏**（避免「已完成」和沙漏同時出現），列尾徽章接手顯示狀態；等倒數結束或送出後就恢復原生燈號。列被懸停時列尾圖示會隱藏，改由懸停卡片顯示同樣的倒數資訊。

## 安裝（本地 DSH web）

本外掛是標準 DSH web 外掛（npm package）：

```sh
# 安裝到本機的 web profile（會進 node_modules）
dsh plugin --profile web add github:akwangho/dsh-fallback-continue
```

然後在你的 `$DSH_HOME/profiles/web/cordis.patch.yml` 加上：

```yaml
- insert:
    - id: fallback-continue
      name: 'dsh-plugin-fallback-continue'
```

最後重啟 `dsh web` 生效。（若只是本機目錄測試，也可直接複製 `lib/`、`locale/` 與 `package.json` 到 `node_modules/dsh-plugin-fallback-continue/`——少了 `locale/` 的話，「設定 → 外掛」清單會抓不到名稱與說明。）

### DSH Desktop 安裝／更新（重要：GitHub 依賴會被 lockfile 釘住）

`github:` 依賴在 profile 的 `pnpm-lock.yaml` 會固定到**當時的 commit**。一旦 profile 曾安裝舊版，之後每次 `pnpm install` 都會還原那個舊 commit，即使 GitHub `main` 已經修好——這正是「明明修好了，Desktop 又出現 `format v4 message requires a producer-owned source kind`」的原因。手動複製檔案到 `node_modules` 只會撐到下一次 install。

請用 repo 內的腳本更新（會更新 lockfile、驗證安裝版本與 v4 source kind）：

```sh
node scripts/install-profile.mjs desktop   # 或 npm run install:desktop
node scripts/install-profile.mjs desktop --check  # 只驗證目前安裝
```

腳本結束後要**完全結束並重開 DSH Desktop**（host 半部只在啟動時載入）。`DSH_HOME` 可覆寫 `~/.dsh`，`PNPM` 可指定 pnpm 執行檔。

## 設定如何儲存（volatile Config）

設定**不再**由外掛自建 namespace 存放，而是走 DSH 標準的 plugin Config 機制：

- `lib/config.js` 宣告 `Config`，六個欄位全部 `.volatile()`。volatile 有兩個關鍵效果：
  1. DSH 的 `settings` service **只**把 volatile 欄位投影成可編輯表單，所以設定頁才存得下。
  2. Loader 會把變更**寫進執行中的 reference**（`loader/volatile-update`）而**不重新掛載外掛**——所以你在設定頁改開關或間隔時，正在倒數的計時與保留中的提示詞都不會被清掉。
- 儲存位置就是 profile 的 `cordis.patch.yml`（DSH 自己寫回），不是外掛的檔案。
- Host 半部只**讀取** config，並在 `loader/volatile-update` 或 `settings/document-updated` 時重新讀取並套用到進行中的循環。瀏覽器半部透過 `ctx.configForms.get('fallback-continue')` 讀寫，跟第一方外掛（如 `dsh-client-ui-theme`）用的是同一套路徑。
- 外掛呼叫 `settings.configure({ auto: false }, ctx.fiber)`，告訴 DSH「這支外掛自帶設定頁」，避免 DSH 再自動產生一份重複表單。
- **namespace 必須等於 profile entry id**，也就是 `cordis.patch.yml` 裡的 `id: fallback-continue`。若你改了 id，設定頁會顯示紅色診斷而不是安靜地存不進去。
- 排程相關的設定（重試間隔、冷卻間隔、上限）一改，**已經在倒數的計時會立即改用新值**重新計算，不會繼續倒舊的數字。
- 啟用外掛**不會**回溯補送已經發生的失敗（那個 turn 早就結束了）；要在**下一次**失敗才開始循環。

## 檔案結構

- `package.json` — npm package（含 `dsh.client` metadata）與唯一版本號來源。
- `locale/en.json`、`locale/zh.json` — 外掛在「設定 → 外掛」清單中的顯示名稱與說明。
- `lib/index.js` — Host 半部（匯出 `Config`、Typert `fallbackContinue` Remote 服務與插件裝配）。
- `lib/config.js` — Config schema（volatile 欄位）與 settings namespace，無 Host 相依、可直接單元測試。
- `lib/controller.js` — 狀態機本體：失敗偵測、遞增間隔、排隊提示詞保留／放行、優先插隊送「繼續」、停止條件。
- `lib/pure.js` — 純函式（intervalFor/normalizeConfig/DEFAULTS/boundaryHasContent 等），無相依、可直接單元測試。
- `lib/client.js` — Client 半部（右下角倒數、輸入框上方的排隊提示詞面板（可編輯）、設定卡、等待清單、自我診斷）。
- `test/host.test.mjs`、`test/controller.test.mjs`、`test/manifest.test.mjs`、`test/client.test.mjs` — 純函式、狀態機、Config schema、manifest 相容性與 Client 半部（浮動視窗）的單元測試（`npm test`）。
- `scripts/install-profile.mjs` — 更新並驗證某個 DSH profile（預設 `desktop`）的安裝：重新解析 GitHub 依賴、確認版本，並檢查安裝副本的 v4 source kind 與 controller 沒有退回 v3 包裝。

## DSH 版本相容性

DSH 在掛載 profile 外掛前會先做**相容性預檢**：讀取外掛 `package.json` 的 `peerDependencies`（不執行任何外掛程式碼），把名稱為 `@deepseek-ai/dsh` 或以 `@deepseek-ai/dsh-` 開頭的 peer 逐一與目前 DSH 版本比對。**只要有一個不符合，整個外掛就會被停用**，stderr 印一行然後外掛在 UI 上完全消失：

```text
dsh: disabling profile plugin row "fallback-continue": Plugin
dsh-plugin-fallback-continue@1.9.4 is incompatible with dsh 0.2.0-rc.2: peerDependencies {...}
```

這正是 1.9.x 在 DSH 從 0.1.x 升到 0.2.x 之後「看不見」的原因：peer 被寫成 `^0.1.0-rc.6`，而 0.x 的 caret 只允許同一個 minor。

因此本外掛的 `@deepseek-ai/dsh-*` peer 一律使用涵蓋整條 0.x 的明確範圍（`>=0.1.0-rc.6 <1.0.0`），不再使用 caret／tilde。`test/manifest.test.mjs` 會直接對 `package.json` 守住這條規則，確保下次 DSH 升級不會又無聲消失。

- 已驗證可載入的 DSH 版本：`0.1.0-rc.6`、`0.1.0-rc.8`、`0.2.0-rc.2`、`0.2.0`、`0.3.0-rc.1`、`0.9.9`。
- DSH `1.x` 刻意不相容：那時需要重新稽核 API，再依 audit 結果放寬。
- `@deepseek-ai/dsh-client-runtime` 在 0.2 已移除，已從 `dsh.client.inject` 移除。
- Client 的 sessions store 在 0.2 移除了 `SessionListState.current`：目前開啟的會話改由 `byId[*].retainedBy.mainView > 0` 判定（與內建 AppFrame／DocumentTitle 相同掃描）。浮動視窗先前讀 `s.current`，因此在 0.2 找不到當前會話而完全不顯示——只剩設定頁能暫停／取消。`test/client.test.mjs` 用 0.2 的 snapshot 形狀守住這條路徑。
- 這些 peer 在執行時都由 DSH host 提供，因此標記為 optional peer，`npm install` 不會把它們抓進本機 `node_modules`。
- 想略過預檢（不建議）：`dsh plugin allow-version` 為 `dsh-plugin-fallback-continue@<版本>` 開豁免。

## 自我診斷

外掛若載入失敗，**不會再無聲消失**：

- 設定頁頂端／底部會列出紅色診斷（缺少 `connection`／`slots`、RPC 連不到 host、slot 註冊失敗等）。
- 連設定頁都註冊不起來時，畫面左下角會出現一個固定的小紅框寫著第一條問題。
- 各個 UI 註冊彼此獨立：其中一項失敗不會連帶讓其他項消失。

## 注意事項

- 重啟 DSH 程序後，等待中的倒數會重來（狀態只在記憶體，不跨程序留存）。
- 「繼續」以 steering（插隊）方式送出：對閒置中的 agent 會直接開始新 turn。配合排隊提示詞保留，送出當下 inbox 已清空，所以「繼續」一定是 driver 下一個領取的輸入，用來先完成尚未完成的任務；保留中的排隊提示詞要等「繼續」成功後才會回到 inbox，因此不會在中斷的任務恢復前先開跑。
- 有些失敗是確定性的（例如模型不支援那麼大的 token 數），重試永遠不會成功——這種請手動處理（換模型或調參數），不要等自動繼續。
- 更新程式後需重啟 `dsh web` 才會生效。

