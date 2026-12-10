package p

import kotlin.test.Test

abstract class CacheContract {
    @Test
    fun evictsOldest() {
        Sut.work()
    }

    class LruCacheTest : CacheContract()
}

class FifoCacheTest : CacheContract()
