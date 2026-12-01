FROM public.ecr.aws/docker/library/node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN sed -i 's/dl-cdn.alpinelinux.org/mirrors.aliyun.com/g' /etc/apk/repositories \
    && apk add --no-cache python3 tzdata
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /app/data && chown node:node /app/data
COPY --chown=node:node server ./server
ARG BB_CLI_PACKAGE
ARG BB_CLI_MODULE_DIR
RUN if [ -n "$BB_CLI_PACKAGE" ]; then       npm install --global "$BB_CLI_PACKAGE" &&       if [ -n "$BB_CLI_MODULE_DIR" ]; then node server/blackboard/cli-compat.js "$BB_CLI_MODULE_DIR"; fi;     fi
USER node
ENV HOST=0.0.0.0 PORT=8787 STORE_BACKEND=sqlite DEV_AUTH=false
EXPOSE 8787
CMD ["node","server/standalone.js"]
