# denpa-wake のイメージ。Node.js標準ライブラリだけで動くので依存は入れない。
# rtcwake (util-linux) と dbus-send (dbus)、ss (iproute2) だけ足す。
FROM node:22-alpine
RUN apk add --no-cache util-linux dbus iproute2 tzdata
ENV TZ=Asia/Tokyo
WORKDIR /app
COPY server.ts /app/server.ts
CMD ["node", "/app/server.ts"]
