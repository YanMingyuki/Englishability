# Englishability

## CSP Nonce Proxy（不修改前端原始碼）

本專案的 `english-nonce-proxy` 會向主機 `9008` 前端取得 HTML，並在每次請求：

1. 產生新的 256-bit nonce。
2. 插入或更新 `<meta name="csp-nonce">`。
3. 注入帶 nonce 的 style bootstrap，替第三方套件建立的 `<style>` 補 nonce。
4. 輸出分離的 `style-src`、`style-src-elem`、`style-src-attr`。
5. 將 HTML 設定為 `Cache-Control: no-store`。

`vue-tinder` 會直接修改 `element.style.opacity`、`transform`、`transition`，因此使用：

```text
style-src-attr 'unsafe-inline'
```

這只開放 style 屬性；`<style>` 標籤仍必須具有當次 nonce。ZAP 仍可能提示這條相容規則。如果規範完全禁止 `unsafe-inline`，只能改寫套件行為。

### 部署

此專案需要 Docker Compose v2：

```bash
sudo docker compose version
sudo docker compose build --no-cache english-nonce-proxy
sudo docker compose up -d english-nonce-proxy
sudo docker compose ps english-nonce-proxy
sudo docker compose logs --tail=50 english-nonce-proxy
```

健康檢查：

```bash
curl -sS http://127.0.0.1:9010/__nonce_health
```

應回傳：

```text
ok
```

### Nginx

將 `deploy/nginx/englishability-locations.conf` 中的 locations 合併到既有 `www.elr.kh.edu.tw` HTTPS `server {}`。

必須移除 `location /` 與 `/api/oidccallback/` 內既有的：

```nginx
proxy_hide_header Content-Security-Policy;
add_header Content-Security-Policy ...;
```

因為 CSP 必須由 Nonce Proxy 產生，Nginx 不可再次覆寫。

套用前先備份並測試：

```bash
sudo nginx -t
sudo systemctl reload nginx
```

### 驗證

```bash
chmod +x scripts/verify_csp.sh
./scripts/verify_csp.sh www.elr.kh.edu.tw
```

成功結果：

```text
PASS: nonce、CSP elem/attr、bootstrap、no-store 均正確
```

這些操作不執行資料庫 migration，也不會刪除 PostgreSQL volume。
