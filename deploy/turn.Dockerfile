# coturn, plus tc (iproute2) so deploy/turn-entrypoint.sh can hold the relay's
# total bandwidth with a queue on the container's own network interface.
#
# The image gives turnserver the file capability NET_BIND_SERVICE, for ports
# below 1024. These ports are all above 1024, so it's taken off: coturn then
# runs with no capabilities at all, and the container doesn't need to allow it.
#
# Pinned by digest as well as tag, as the app's image (Dockerfile).
FROM coturn/coturn:4.19@sha256:ccdbc51e6f072130b0fc9eebda21f8d026d0a25581746c52557e887818011a3f

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 libcap2-bin \
 && setcap -r /usr/bin/turnserver \
 && rm -rf /var/lib/apt/lists/*
USER nobody:nogroup
