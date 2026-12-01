FROM node:20-alpine

WORKDIR /usr/src/app

ENV NODE_ENV=production

# Canvas text rendering needs system fonts inside the Alpine runtime image.
RUN apk add --no-cache fontconfig ttf-dejavu font-noto font-noto-emoji font-noto-cjk && fc-cache -f

COPY package*.json ./
RUN npm ci --omit=dev && npm install --no-save --omit=dev @napi-rs/canvas

COPY . .

EXPOSE 3000

CMD ["npm", "start"]
