package p

import org.testng.annotations.Test

abstract class RepositoryTestBase {
    protected abstract fun createRepository(): Any

    protected open fun seed() {
    }
}

@Test
class JdbcRepositoryTest : RepositoryTestBase() {
    override fun createRepository(): Any = Sut

    override fun seed() {
        Sut.work()
    }

    fun findsById() {
        seed()
        Sut.work()
    }
}
