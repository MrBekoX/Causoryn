package p;
import jakarta.ws.rs.*;

@Path("/own")
public class S {
  @GET @Path("/x") public String x() { return ""; }
}
