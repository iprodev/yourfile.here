# The command-line app as an image, for a home server or a NAS: one static
# program and nothing else. The release workflow builds it for each kind of
# Linux processor from the programs tool/build-cli.sh made, put in
# bin/<Docker's name for the kind>/yourfile-cli, and pushes it as
# ghcr.io/<owner>/yourfile-cli.
#
# It keeps its pairings in /state and saves what paired devices send in
# /inbox, turning down everything else (app/README.md says how to pair it).
FROM scratch
ARG TARGETARCH
ARG TARGETVARIANT
COPY bin/${TARGETARCH}${TARGETVARIANT}/yourfile-cli /yourfile-cli
ENV YOURFILE_STATE=/state/cli.json
VOLUME ["/state", "/inbox"]
ENTRYPOINT ["/yourfile-cli"]
CMD ["nearby", "--paired", "--name", "Home server", "--out", "/inbox"]
