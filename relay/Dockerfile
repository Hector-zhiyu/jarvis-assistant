FROM node:24-bookworm-slim
WORKDIR /srv/jarvis-relay
RUN mkdir /data && chown node:node /data
COPY --chown=node:node server.cjs store.cjs providers.cjs ./
USER node
ENV JARVIS_RELAY_HOST=0.0.0.0 JARVIS_RELAY_PORT=8787 JARVIS_RELAY_DB=/data/relay.sqlite
EXPOSE 8787
CMD ["node", "server.cjs"]
