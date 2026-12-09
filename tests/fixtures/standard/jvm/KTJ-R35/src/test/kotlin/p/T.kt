package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

abstract class Base {
    protected open fun seed() {
    }
}

abstract class Mid : Base() {
    override fun seed() {
    }
}

@Test
class T : Mid() {
    override fun seed() {
        Sut.work()
    }

    fun runs() {
        Sut.work()
    }
}
