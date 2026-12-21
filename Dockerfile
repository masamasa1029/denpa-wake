# denpa-wake のイメージ。Node.js標準ライブラリだけで動くので依存は入れない。
# rtcwake (util-linux) と dbus-send (dbus) だけ足す。
FROM node:22-alpine
RUN apk add --no-cache util-linux dbus tzdata
ENV TZ=Asia/Tokyo
WORKDIR /app
COPY src /app/src
CMD ["node", "/app/src/server.ts"]
