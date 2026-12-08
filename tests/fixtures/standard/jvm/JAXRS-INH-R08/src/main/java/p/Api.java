package p;
import jakarta.ws.rs.*;

public interface Api {
  @GET @Path("/a") String a(@QueryParam("q") java.util.List<String> q);
  @GET @Path("/b") String b(@QueryParam("q") java.util.Optional<String> q);
  @GET @Path("/c") String c(@QueryParam("q") java.util.UUID id);
  @GET @Path("/d") String d(@QueryParam("q") java.lang.String s);
}
