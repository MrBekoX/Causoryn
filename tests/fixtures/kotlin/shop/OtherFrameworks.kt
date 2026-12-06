package com.shop.tests

import org.junit.Test
import kotlin.test.Test as KTest
import org.testng.annotations.Test as NgTest

class LegacyTest {
    @Test
    fun junitFour() {
    }
}

class KotlinTest {
    @KTest
    fun kotlinTest() {
    }
}

class NgSuite {
    @NgTest
    fun testNg() {
    }
}
