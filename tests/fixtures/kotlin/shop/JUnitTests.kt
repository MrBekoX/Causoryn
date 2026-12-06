package com.shop.tests

import com.shop.decl.Order
import org.junit.jupiter.api.Disabled
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest

class OrderTest {
    @Test
    fun `adds two numbers`() {
        val order = Order(1)
        order.total()
    }

    @Test
    @Disabled
    fun disabled() {
    }

    @ParameterizedTest
    fun parameterized(value: Int) {
        helper()
    }

    fun helper() {
    }
}
