<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::get('/u/{user}', [UserController::class, 'show'])->scopeBindings()->withTrashed()->can('view', 'user')->defaults('x', 1);
