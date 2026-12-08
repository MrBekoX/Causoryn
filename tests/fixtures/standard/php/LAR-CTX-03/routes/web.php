<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

foreach (['users', 'posts'] as $name) {
    Route::get("/$name", [UserController::class, 'index']);
}
