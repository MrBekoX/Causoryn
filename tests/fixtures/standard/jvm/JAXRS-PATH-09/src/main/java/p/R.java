package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET @Path("/{id: \\d+}") public String x(@PathParam("id") String id) { return ""; }
}
