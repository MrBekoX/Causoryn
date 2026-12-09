package p

import org.testng.annotations.Test
import org.testng.annotations.BeforeMethod

abstract class Base {
    protected open fun seed() {
    }
}
