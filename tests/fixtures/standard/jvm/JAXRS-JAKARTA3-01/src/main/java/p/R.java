package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET @Path("/x/{id}") public String x(@PathParam("id") String id) { return ""; }
  @POST public String y() { return ""; }
  @DELETE @Path("z") public void z() { }
}
