FROM node:22-slim

WORKDIR /app
COPY packages/cli/dist/cli.js /app/cli.js

ENV QUOTAWARDEN_HOME=/data
VOLUME ["/data"]
EXPOSE 4318

ENTRYPOINT ["node", "/app/cli.js"]
CMD ["hub", "start", "--host", "0.0.0.0", "--port", "4318"]
