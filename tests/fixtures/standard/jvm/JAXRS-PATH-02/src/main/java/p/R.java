package p;
import jakarta.ws.rs.*;

@Path("/r/")
public class R {
  @GET @Path("/x/") public String x() { return ""; }
}
