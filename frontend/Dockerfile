FROM node:22-alpine
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# Used at build time by next.config.ts
ARG API_URL=http://api:3001
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN API_URL=$API_URL npm run build && mkdir -p .next/cache && chown -R node:node .next
USER node
CMD ["npm", "start"]
