package com.shop.calls

import com.shop.decl.Order
import com.shop.decl.topLevel

class Repo {
    fun save(value: Int): Int = value

    fun find(): Int = 1
}

class Service(private val repo: Repo) {
    private val other: Repo = Repo()

    fun place(order: Order): Int {
        val local = Repo()
        repo.save(1)
        local.find()
        this.helper()
        helper()
        other.save(2)
        order.total()
        Order.create()
        topLevel(1)
        mystery.run()
        repo?.save(3)
        return untyped().toInt()
    }

    fun helper() {
    }

    fun withLambda(items: List<Int>) {
        items.forEach { helper() }
        run(1) { helper() }
        val text = "value ${repo.find()} and fun fake() {}"
        listOf(1).map { it + 1 }.filter { it > 2 }
    }
}

open class Child : Service(Repo()) {
    fun again() {
        helper()
        super.helper()
    }
}
