REPOSITORY = ghcr.io/agoric/cosmic-swingset
REPOSITORY_SDK = ghcr.io/agoric/agoric-sdk
SS := ../cosmic-swingset/
DOCKER_BUILD ?= docker build
PLATFORMS = linux/amd64 linux/arm64

# Use make DOCKER_BUILD='$(ORB_BUILD}' if you want to build multiplatform under orbstack
ORB_BUILD ?= docker buildx build --load --builder=orbstack --platform=$(subst $(space),$(comma),$(strip $(PLATFORMS)))
EXTRACT_BUILD_TAR = agd-build
EXTRACT_BUILD_DIR = /usr/src/agoric-sdk/golang/cosmos/build

TAG := unreleased

empty :=
space := $(empty) $(empty)
comma := ,

default: docker-build

docker-show-fat:
	date > show-fat-bust-cache.stamp
	$(DOCKER_BUILD) --file=Dockerfile.show-fat ../..

docker-build: docker-build-sdk docker-build-solo \
	docker-build-setup docker-build-ssh-node

docker-build-sdk:
	cd ../../golang/cosmos && $(MAKE) embargo
	$(DOCKER_BUILD) \
		-t $(REPOSITORY_SDK):$(TAG) --file=Dockerfile.sdk ../..
	docker tag $(REPOSITORY_SDK):$(TAG) $(REPOSITORY_SDK):latest

extract-build:
	set -e; \
	pimg="$(REPOSITORY_SDK):$(TAG)"; \
	cids=; trap 'status=$$?; rm -f "$$ptar.$$$$"; test -z "$$cids" || { set -x; docker rm$$cids; }; exit "$$status"' EXIT; \
	for p in $(PLATFORMS); do \
	  ptar=$$(echo "$(EXTRACT_BUILD_TAR)-$(TAG)-$$p.tar.gz" | sed -e 's!/!_!g'); \
	  echo "starting $$pimg $$p container"; \
	  cid=$$(docker run --detach --entrypoint /bin/bash --platform "$$p" "$$pimg" exit 0); \
	  cids="$$cids $$cid"; \
	  echo "extracting $$ptar"; \
	  docker cp "$$cid:$(EXTRACT_BUILD_DIR)" - | gzip -c > "$$ptar.$$$$"; \
	  test -s "$$ptar.$$$$" && mv "$$ptar.$$$$" "$$ptar"; \
	done

docker-build-setup:
	$(DOCKER_BUILD) --build-arg=TAG=$(TAG)  -t $(REPOSITORY)-setup:$(TAG) .
	docker tag $(REPOSITORY)-setup:$(TAG) $(REPOSITORY)-setup:latest

docker-build-solo:
	$(DOCKER_BUILD) --build-arg=TAG=$(TAG) -t $(REPOSITORY)-solo:$(TAG) ../solo
	docker tag $(REPOSITORY)-solo:$(TAG) $(REPOSITORY)-solo:latest

docker-build-ssh-node:
	$(DOCKER_BUILD) --build-arg=TAG=$(TAG)  -t ghcr.io/agoric/ssh-node:$(TAG) --file=Dockerfile.ssh-node ./docker
	docker tag ghcr.io/agoric/ssh-node:$(TAG) ghcr.io/agoric/ssh-node:latest

# ./docker is an emptyish directory.
docker-build-ibc-alpha:
	$(DOCKER_BUILD) --build-arg=SDK_TAG=$(TAG) -t $(REPOSITORY_SDK):ibc-alpha --file=Dockerfile.ibc-alpha ./docker
