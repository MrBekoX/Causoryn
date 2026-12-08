package p
import jakarta.ws.rs.*

@Path("/r")
class R {
  @GET @Path("/x") fun x(): String = ""
  @POST fun y(): String = ""
}
