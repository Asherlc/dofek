FROM eclipse-temurin:25-jdk-alpine@sha256:22edbb1021420ae6e248519d1af07577742314d67d4c60fcbb2e285b7e47fa78 AS offloader-build

RUN apk add --no-cache patch=2.8.1-r0
WORKDIR /src
ADD --checksum=sha256:687e2670dfb71ad10fd9972957de7426e4596a095b08781364950c4aa3fcafde \
    https://archive.apache.org/dist/pulsar/pulsar-5.0.1/apache-pulsar-5.0.1-src.tar.gz /tmp/pulsar-source.tar.gz
RUN tar -xzf /tmp/pulsar-source.tar.gz --strip-components=1 && rm /tmp/pulsar-source.tar.gz
COPY repeatable-offload-payload.patch /tmp/repeatable-offload-payload.patch
RUN patch -p1 < /tmp/repeatable-offload-payload.patch
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew :tiered-storage:tiered-storage-jcloud:testClasses \
      :tiered-storage:tiered-storage-jcloud:nar \
      :tiered-storage:tiered-storage-jcloud:checkstyleMain \
      :tiered-storage:tiered-storage-jcloud:checkstyleTest \
      -PtestRetryCount=0 -PtestMaxParallelForks=1 \
      --max-workers=2 --no-daemon \
      -Dorg.gradle.jvmargs='-Xmx1500m -Xss2m -XX:+UseG1GC' \
      > /tmp/offloader-build.log 2>&1; \
    result=$?; tail -n 30 /tmp/offloader-build.log; exit "$result"

# End compiler and style worker processes before starting the test JVM.
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew :tiered-storage:tiered-storage-jcloud:test \
      --tests '*BlobStoreManagedLedgerOffloaderTest' \
      -PtestRetryCount=0 -PtestMaxParallelForks=1 \
      --max-workers=2 --no-daemon \
      -Dorg.gradle.jvmargs='-Xmx1500m -Xss2m -XX:+UseG1GC' \
      > /tmp/offloader-test.log 2>&1; \
    result=$?; tail -n 30 /tmp/offloader-test.log; exit "$result"

FROM apachepulsar/pulsar:5.0.2@sha256:76f97de0c6a2935f7744a9eadad4e78d17d30c8e57c6bd51712a388a70140c40
COPY --from=offloader-build /src/tiered-storage/jcloud/build/libs/tiered-storage-jcloud-5.0.1.nar \
    /pulsar/offloaders/tiered-storage-jcloud-5.0.1.nar
