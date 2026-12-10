package com.shop.web

import io.ktor.server.application.Application
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route
import io.ktor.server.routing.routing

fun Application.module() {
    routing {
        get("/hello") {
            helper()
        }
        route("/api") {
            post("/orders") {
            }
            route("/v2") {
                get("/items/{id}") {
                }
            }
        }
        get("/dynamic" + suffix) {
        }
    }
}

fun helper() {
}
