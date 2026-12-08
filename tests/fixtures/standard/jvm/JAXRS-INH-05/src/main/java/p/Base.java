package p;
import jakarta.ws.rs.*;

@Path("/base")
public abstract class Base {
  @GET @Path("/x") public String x() { return ""; }
}
