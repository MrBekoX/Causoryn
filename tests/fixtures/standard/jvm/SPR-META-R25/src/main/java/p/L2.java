package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@L1
public @interface L2 {
  @AliasFor(annotation = L1.class, attribute = "a") String[] value() default {};
  @AliasFor(annotation = L1.class, attribute = "b") String[] path() default {};
}
