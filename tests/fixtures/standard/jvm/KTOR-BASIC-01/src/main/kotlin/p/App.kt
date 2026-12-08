package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

fun Application.module() {
  routing {
    get("/g") { call.respondText("g") }
    post("/p") { }
    put("/u") { }
    delete("/d") { }
    patch("/pa") { }
    head("/h") { }
    options("/o") { }
  }
}
