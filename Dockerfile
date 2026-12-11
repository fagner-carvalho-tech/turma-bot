FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ENV NODE_ENV=production SIM_ENABLED=false DB_PATH=/data/turma.db
VOLUME /data
EXPOSE 3000
CMD ["npx", "tsx", "src/server.ts"]
