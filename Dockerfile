FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production

# Build tools needed to compile the database package (better-sqlite3)
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# /app/data holds the database, uploads and catalog photos — mount a persistent volume here
VOLUME ["/app/data"]
EXPOSE 3000
CMD ["node", "server.js"]