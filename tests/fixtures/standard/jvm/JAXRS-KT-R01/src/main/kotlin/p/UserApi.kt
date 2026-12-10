package p

import jakarta.ws.rs.GET
import jakarta.ws.rs.Path
import jakarta.ws.rs.PathParam
import jakarta.ws.rs.Produces

@Path("/users")
interface UserApi {
    @GET
    @Path("/{id}")
    fun get(@PathParam("id") id: String): String

    @GET
    fun list(): String
}

class UserResource : UserApi {
    override fun get(@PathParam("id") id: String): String = id

    @Produces("application/json")
    override fun list(): String = ""
}

@Path("/orders")
class OrderResource {
    @GET
    @Path("{id}")
    fun get(@PathParam("id") id: String): String = id
}
