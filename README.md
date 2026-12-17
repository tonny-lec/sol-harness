# sol-harness

GPT-6.2 Sol (`gpt-6.2-sol`) を実務のソフトウェア開発で安定して使うための、Node.js 24 / TypeScript 製アウターハーネス CLI です。インナーの実行基盤として `codex exec` を利用し、着手時の意図把握・低摩擦ゲート・契約ベース単発実行・独立検証を 3 フェーズで制御します。

## アーキテクチャ（3 フェーズ構成）

1. **Phase 1: Intent Intake & Gate** (`src/intake.ts`, `schemas/intake.schema.json`)
   - `codex exec -s read-only --ephemeral --ignore-user-config --output-schema`（`effort=high`）で対象リポジトリを先行調査し、意図・変更スコープ・制約・未確定事項を構造化 JSON として抽出します。
   - **自動通過ゲート**: 未確定事項（`unresolved_decisions`）とリスクフラグ（`risk_flags`）が無ければそのまま自動通過します。
   - **1 回確認ゲート**: 仕様や互換性に影響する未確定事項がある場合のみ、選択肢と推奨デフォルトをまとめて 1 回確認し、モデル履歴の外に **Task Contract**（`contract.json`）を確定保存します。
2. **Phase 2: Scoped Fresh Execution** (`src/execute.ts`)
   - 確定した Task Contract のみを渡してクリーンな 1 ターン `codex exec -s workspace-write`（`approval_policy="never"`, 既定 `effort=medium`）を実行します。
   - 認証は `CODEX_API_KEY` → `OPENAI_API_KEY` → 既存の `codex` サブスクリプションログインの順で自動解決します（`src/auth.ts`）。
3. **Phase 3: Independent Verification** (`src/verify.ts`)
   - 実行前の作業ツリー（既存の未コミット変更・未追跡ファイル）を保全し、今回の変更差分のみを対象にスコープ外編集と新規抑止ディレクティブ（`@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `# noqa`, `# type: ignore`, `.skip(`）を検査します。
   - `--verify` 指定コマンドまたは `package.json` から決定論的に検出した `typecheck` / `test` スクリプトを実行し、`passed / failed / skipped / unavailable` を分離報告します。

## 前提条件・セットアップ

- Node.js `>= 24.0.0`（ネイティブ TypeScript 実行を利用）
- `codex` CLI（例: `codex-cli 0.177.4`）が利用可能であること
- 認証: `CODEX_API_KEY` または `OPENAI_API_KEY`（未設定時は既存の `codex login` 状態へフォールバック）

```bash
npm install
```

## 使い方

```bash
node ./bin/sol.ts "<タスク指示>"
```

主なオプション:

- `-C, --cwd <dir>`: 対象リポジトリのディレクトリ（既定: カレントディレクトリ）
- `--effort <low|medium|high|xhigh|max>`: Phase 2 の推論深度（既定: `medium`）
- `--intake-effort <medium|high|xhigh>`: Phase 1 Intake の推論深度（既定: `high`）
- `--verify <cmd>`: 検証コマンドを明示指定（複数回指定可、シェルメタ文字不可）
- `--no-verify`: Phase 3 のテスト・検証コマンド実行をスキップ
- `--dry-run`: Phase 1 Intake と Task Contract 生成のみ行い、編集せず終了
- `--direct`: Phase 1 を省略して Phase 2 + 3 を実行
- `--accept-defaults`: 曖昧な依頼時に推奨デフォルトを自動選択（非対話環境向け）
- `--contract-out <path>`: Task Contract JSON の保存先を指定
- `--json`: 最終結果を JSON で標準出力へ出力

## 検証コマンド

```bash
npm run typecheck
npm test
```
