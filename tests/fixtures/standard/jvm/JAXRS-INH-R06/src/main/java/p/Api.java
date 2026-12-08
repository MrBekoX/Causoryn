package p;
import jakarta.ws.rs.*;
@Path("/api")
public interface Api {
  @GET @Path("/c") String c();
  @GET @Path("/d") String d(String x);
  @POST @Path("/e") String e();
  @PUT @Path("/f") String f(int a);
}
