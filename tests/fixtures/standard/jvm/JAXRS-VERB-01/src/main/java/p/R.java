package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET @Path("/g") public String g() { return ""; }
  @POST @Path("/po") public String po() { return ""; }
  @PUT @Path("/pu") public String pu() { return ""; }
  @DELETE @Path("/d") public String d() { return ""; }
  @PATCH @Path("/pa") public String pa() { return ""; }
  @HEAD @Path("/h") public String h() { return ""; }
  @OPTIONS @Path("/o") public String o() { return ""; }
}
