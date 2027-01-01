# Production Backend Container (Node 22 + Python 3 + pytest)
# Ready for Render Free Web Service / Railway / Fly.io
FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pytest gcc g++ sqlite3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy LMS API clients (no .env / no node_modules) and web backend
COPY api/api_client.ts api/package.json ./api/
COPY lms-api/lms-api/api_client.ts lms-api/lms-api/course_client.ts lms-api/lms-api/package.json ./lms-api/lms-api/
COPY web/package.json web/package-lock.json ./web/

WORKDIR /app/web
RUN npm ci --include=dev

COPY web ./
RUN npm run build

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PYTHON_BIN=python3
ENV NODE_OPTIONS="--dns-result-order=ipv4first"
EXPOSE 3456

CMD ["npm", "run", "start"]
