# denpa-wake のイメージ。
# 1段目で型チェックを回し、通らなければビルドを失敗させる
# (import漏れのような見落としを、ローカル修正時にも気づけるように)。
FROM node:22-alpine AS check
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run check

# 2段目が本番イメージ。Node.js標準ライブラリだけで動くので依存は入れない。
# rtcwake (util-linux) と dbus-send (dbus) だけ足す。
FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/masamasa1029/denpa-wake"
RUN apk add --no-cache util-linux dbus tzdata
ENV TZ=Asia/Tokyo
WORKDIR /app
COPY --from=check /app/src /app/src
CMD ["node", "/app/src/server.ts"]
