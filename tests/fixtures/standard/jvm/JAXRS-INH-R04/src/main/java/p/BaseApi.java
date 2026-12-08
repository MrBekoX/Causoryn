package p;
import jakarta.ws.rs.*;
public interface BaseApi {
  @GET @Path("/l")
  String list();
}
