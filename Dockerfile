FROM docker.io/library/nginx@sha256:e34b30a4e3653605a212b827a52133b54fb40b187547e5899ecd5f0cbe5f9e90
COPY --chmod=0444 nginx.conf /etc/nginx/nginx.conf
COPY --chmod=0555 check-release /usr/local/bin/check-release
COPY --chmod=0444 assets.sha256 release.json /opt/
COPY site/ /srv/site/
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/usr/local/bin/check-release"]
ENTRYPOINT ["/usr/sbin/nginx"]
CMD ["-g","daemon off;"]
