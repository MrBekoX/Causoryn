package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET @Path("/a") public String m() { return ""; }
  @GET @Path("/b") public String m(@QueryParam("q") String q) { return ""; }
}
