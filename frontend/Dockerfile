# Frontend image: build the React + TypeScript + Tailwind SPA with Vite,
# then serve the static bundle with nginx (which also proxies API, webhook,
# unsubscribe and tracking routes to the api service — see nginx.conf).
# Build context is ./frontend.
FROM node:20-alpine AS build

WORKDIR /app

# Dependencies first, so this layer is cached until package.json changes.
# `npm install` (not `npm ci`) so the build also works before a
# package-lock.json is committed.
COPY package*.json ./
RUN npm install

COPY . .

# Baked into the bundle at build time. Default is relative: nginx proxies
# /api/ to the api container, so no rebuild is needed per hostname.
ARG VITE_API_URL=/api/v1
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build

FROM nginx:alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
