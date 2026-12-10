# たべつな

子ども食堂と受取拠点のスタッフで、食品の在庫と予約を共有するアプリです。画面とAPIをCloudflare Workersで配信し、データをCloudflare D1に保存します。

[たべつな 運用版を開く](https://tabetsuna.kodomojyanaimon.workers.dev)

## デモ

[運用版と同じ画面のデモを開く](https://tabetsuna-demo.kodomojyanaimon.workers.dev)

子ども食堂は `hidamari`（須賀食品）または `aozora`（豆心フーズ）、スタッフは `staff` でログインします。共通の試作用パスワードはデモのログイン画面に表示します。デモ専用D1の在庫、予約、団体情報は利用者間で共有され、日本時間で日付が変わると次の画面更新時に初期化されます。団体のサンプル利用人数はひだまり50人、あおぞら100人です。共通IDは固定で、パスワード変更と新規IDの発行は運用版で行います。

手動でやり直すときは、スタッフの管理画面で「デモデータをリセット」を押します。確認画面から実行すると、両拠点の予約・在庫・団体情報がサンプル状態に戻ります。

デモを初めてセットアップする場合は、専用DBの名前と設定ファイルを指定して初期化します。

```sh
npx wrangler d1 migrations apply tabetsuna-demo --remote --config wrangler.demo.jsonc
npx wrangler d1 execute tabetsuna-demo --remote --config wrangler.demo.jsonc --file demo/initialize.sql
npx wrangler deploy --config wrangler.demo.jsonc
```

## ローカルで試す

```sh
npm ci
npm test
npm run db:local
npm run dev
```

別のターミナルで `npm run setup -- --local` を実行し、表示された初期設定リンクで管理者IDとパスワードを設定します。

## Cloudflareで運用する

1. `npx wrangler login` で、公開先のCloudflareアカウントを承認します。
2. `npm run deploy` でWorkerを作成します。設定は `wrangler.jsonc` の `DB` にD1データベース `tabetsuna` を割り当てます。
3. `npm run db:remote` でD1にテーブルを作成します。
4. `npm run setup -- --remote https://実際のWorkerのURL` で初期設定リンクを発行し、最初の管理者を登録します。リンクは30分有効で、管理者を登録すると使用済みになります。初期設定リンクは管理者本人が使ってください。

GitHubからの自動配信を設定する場合は、Cloudflare の **Workers & Pages → tabetsuna → Settings → Builds → Connect** で `furusapo/tabetsuna` を選びます。D1のマイグレーションは、変更を確認してから `npm run db:remote` で反映します。[WorkersのGitHub連携](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/) · [D1のマイグレーション](https://developers.cloudflare.com/d1/reference/migrations/)

## No.002の運用手順

- **管理者**は「団体一覧」で、紙の申込書に基づいて団体を登録し、利用承認と通常の利用人数を設定してIDを発行します。既存団体は「団体情報を編集する」から設定できます。特別な活動日の豆腐上限は団体ごとに設定します。
- **団体**は初回に仮パスワードを変更します。食品一覧の初期表示は全拠点です。引き取り先と時間を確認してから予約してください。豆腐は通常の利用人数の半分を切り捨てた数量まで、活動日単位で予約できます。人数未設定時は管理者に連絡してください。
- **拠点スタッフ**は担当拠点の食品、予約、引き渡しを管理します。食品登録時に「豆腐」を選ぶと丁単位で上限の対象になります。引き取り可能日を空欄にすると、予約する日から活動予定日まで選べます。
- **活動報告**は新バージョンで引き渡しを確定した食品が対象です。活動日ごとに入力し、期限は日本時間で活動日の7日後の終了時です。活動日の終了後に未提出分がある間は食品の閲覧と新規予約が止まります。確認済みの予約は予約履歴から見られます。管理者は紙の報告を代理入力でき、拠点スタッフは担当メーカーの提出済み報告を見られます。

### デモと運用版の更新

1. 更新前のソースコミットと公開中のWorkerバージョンを、デモと運用版それぞれで記録します。D1エクスポートを取得し、アクセスを制限した場所に保存します。バックアップには連絡先などが含まれます。
2. テスト用DBで、旧スキーマに既存データを作成してからNo.002のマイグレーションを適用します。団体・在庫・予約のID、数量、引き渡し履歴を照合し、報告対象の開始点と権限を確認します。
3. デモの設定ファイルを指定してマイグレーション、サンプルの利用人数の補完、デプロイを実施します。既存のデモで商品・報告に触れる確認は日次のサンプル初期化に注意してください。
4. GitHubの更新コミットを確認し、`wrangler.jsonc` と `tabetsuna` の組み合わせで運用版のマイグレーションを適用してから公開します。デモの初期化SQLは手順3でのみ使用します。

復旧時は、まず対象Workerと症状を確かめます。No.002のマイグレーションは既存テーブルのデータを維持します。緊急時のWorker版の切り戻しは、記録した版と現在のDBに互換性があることを確認して実施します。旧画面には活動報告機能がないため、報告制限開始後の復旧はNo.002互換の修正版を優先します。DBの時点復元は、その後に入力された予約や報告が失われるため、バックアップと復元候補を別DBで照合してから判断します。

### 新規食材通知

新規公開時に、承認済み団体のメールアドレスごとに送信キューを作ります。送信状態は `product_notifications` に記録します。Cloudflare Email Sendingの送信元ドメインと契約を確認したうえで、運用版に `PRODUCT_MAIL` の送信バインディングと `PRODUCT_MAIL_FROM` を設定し、必要に応じてキュー処理のCron Triggerを追加します。デモには送信設定を追加しません。

現行の設定ファイルではメールを送信できる状態にしていないため、公開しても外部送信は始まりません。既存の契約と認証済み送信元で利用できることを確認し、新規費用が必要な場合は承認後に有効化します。未確認の一般宛先へ送る場合、公式料金はWorkers Paidが月額最低5米ドル、3,000通まで込みです。[Cloudflareのメール料金](https://developers.cloudflare.com/email-service/platform/pricing/) · [送信元の設定](https://developers.cloudflare.com/email-service/get-started/send-emails/)

既存2拠点とメーカーは `pickup_sites` と `manufacturers` に登録します。新しい拠点を追加するときは、既存の在庫・予約・スタッフの拠点値を制限するDB制約も、既存データを引き継ぐマイグレーションで更新します。

パスワードはscryptで照合用のハッシュを作成し、D1に保存します。アプリは同一オリジンのセッションCookieを使い、サーバーで操作権限を確認します。ブラウザ保存版で操作したサンプルデータは、運用開始時には別扱いです。

郵便番号の住所データは日本郵便の2026年10月30日更新分です。[日本郵便の住所データ](https://www.post.japanpost.jp/service/search/zipcode/download/utf-zip.html)
