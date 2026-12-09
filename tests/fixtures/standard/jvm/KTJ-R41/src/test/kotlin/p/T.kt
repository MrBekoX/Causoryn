package p

import kotlin.test.Test

class Repo

class RepoTest(private val repo: Repo) {
    @Test
    fun saves() {
        Sut.work()
    }
}
