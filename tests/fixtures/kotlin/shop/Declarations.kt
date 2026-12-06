package com.shop.decl

typealias Names = List<String>

fun topLevel(a: Int, b: String = "x"): Int = a + 1

fun String.shout(times: Int): String {
    return this
}

val topProperty = 1

abstract class Shape(val sides: Int) {
    abstract fun area(): Int

    fun describe(): String {
        return "shape"
    }
}

class Order(val id: Int, private val repo: Repo) : Shape(4), Auditable {
    constructor(id: Int) : this(id, Repo())

    companion object Factory {
        fun create(): Order = Order(1)
    }

    override fun area(): Int = id

    fun total(): Int {
        if (id > 0) {
            return 1
        }
        return 0
    }
}

object Singleton {
    fun hello() {
    }
}

data class Point(val x: Int, val y: Int)

sealed class Result

enum class Color {
    RED,
    GREEN;

    fun label(): String = "c"
}

fun interface Handler {
    fun handle(x: Int): Int
}

interface Auditable {
    fun audit()

    fun defaulted() {
    }
}

expect class Platform

actual fun platformName(): String = "jvm"

class Delegating(private val inner: Auditable) : Auditable by inner
