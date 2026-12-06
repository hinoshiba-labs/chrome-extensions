# 配布と更新

拡張機能ごとに独立したバージョンを付けます。GitHub Releases の ZIP は個人利用の手動インストールと Chrome Web Store への提出に共用できます。一般ユーザー向けのインストールと自動更新を提供する場合は、開発者アカウントからストアに提出して審査を受けます。[Chrome の配布方法](https://developer.chrome.com/docs/extensions/how-to/distribute)・[ストア提出用 ZIP の要件](https://developer.chrome.com/docs/webstore/prepare)

## ローカルで確認する

リポジトリ直下で Node.js 24 と Python 3.9 以降を使います。次のコマンドは依存パッケージのインストールを必要としません。

```sh
node --test tests/*.mjs
python3 -m unittest discover -s tests -p 'package*.py'
python3 scripts/package.py --tag tab-shelf-v1.2.0
unzip -l dist/tab-shelf-1.2.0.zip
(cd dist && shasum -a 256 -c tab-shelf-1.2.0.zip.sha256)
```

Tab Shelf は ZIP を展開し、Chrome for Testing で動作を確認できます。試験には専用の一時プロファイルを使います。

```sh
unzip dist/tab-shelf-1.2.0.zip -d dist/tab-shelf-1.2.0
CHROME_BIN="/path/to/chrome-for-testing" EXTENSION_DIR="$PWD/dist/tab-shelf-1.2.0" node scripts/browser-smoke.mjs
```

`scripts/packages/<拡張機能名>.txt` に記載したファイルだけを、`extensions/<拡張機能名>/` から ZIP に収録します。`manifest.json` は ZIP の直下です。リリース前に ZIP を展開し、その内容を Chrome のデベロッパーモードで読み込んで動作を確かめてください。

## GitHub Releases に公開する

1. 対象の `manifest.json` の `version` を更新し、権限、変更内容、収録ファイル、CI の結果をレビューします。
2. 確認したコミットに `<拡張機能名>-v<version>` タグを作成し、プッシュします。Tab Shelf の例は次のとおりです。

   ```sh
   git tag -a tab-shelf-v1.2.0 -m "Tab Shelf 1.2.0"
   git push origin tab-shelf-v1.2.0
   ```

3. Actions の「Check and release extensions」がテスト、バージョン照合、ZIP 作成を行います。公開ジョブがチェックサムを照合し、同じタグの Release に ZIP と `.zip.sha256` を添付します。配信後に修正が必要な場合は、バージョンを上げて新しい Release を作成します。

PR とビルドのジョブはリポジトリの読み取り権限で動作し、タグの公開ジョブにのみ書き込み権限を付与しています。利用する Action はコミット SHA で固定しています。[GitHub Actions のセキュリティ指針](https://docs.github.com/en/actions/reference/security/secure-use)・[GitHub CLI の release create](https://cli.github.com/manual/gh_release_create)

## 拡張機能を追加する

`extensions/<拡張機能名>/` に Manifest V3 の拡張機能を置き、配布対象の相対パスを `scripts/packages/<拡張機能名>.txt` に 1 行ずつ追加します。一覧とテストを更新し、`python3 scripts/package.py --all` ですべての ZIP を作成できます。
