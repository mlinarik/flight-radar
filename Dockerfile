FROM node:20-alpine

WORKDIR /app

# Install deps first for better layer caching
COPY package.json ./
RUN npm install --omit=dev

# App source
COPY server.js ./
COPY public ./public

EXPOSE 3000
CMD ["node", "server.js"]
