package p

import kotlin.test.Test

class RepoTest(private val size: Int = 3) {
    @Test
    fun saves() {
        Sut.work()
    }
}
