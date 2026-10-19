# Node 22 는 2027-04 에 지원 종료. 현재 LTS 인 24 를 쓴다 (코드는 22 이상이면 동작).
FROM node:24-alpine

ENV NODE_ENV=production
ENV PORT=8080
WORKDIR /app

# 외부 패키지 의존성이 없어서 npm install 단계가 필요 없다.
COPY package.json ./
COPY src ./src

# 숫자 UID 여야 Kubernetes 의 runAsNonRoot 검사를 통과한다 (node 사용자 = 1000).
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- "http://127.0.0.1:${PORT}/_/healthz" || exit 1
CMD ["node", "src/server.js"]
