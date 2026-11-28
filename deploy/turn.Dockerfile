# coturn, plus tc (iproute2) so deploy/turn-entrypoint.sh can hold the relay's
# total bandwidth with a queue on the container's own network interface.
#
# The image gives turnserver the file capability NET_BIND_SERVICE, for ports
# below 1024. These ports are all above 1024, so it's taken off: coturn then
# runs with no capabilities at all, and the container doesn't need to allow it.
FROM coturn/coturn:4.19

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 libcap2-bin \
 && setcap -r /usr/bin/turnserver \
 && rm -rf /var/lib/apt/lists/*
USER nobody:nogroup
